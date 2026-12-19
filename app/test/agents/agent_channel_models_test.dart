import 'package:dsh_app/state/agent_backend_state.dart';
import 'package:dsh_app/state/agent_settings_state.dart';
import 'package:dsh_app/state/model_channels_state.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

const _native = AgentOption(id: 'native', label: 'Native');
const _relay = ModelChannel(
  id: 'relay',
  name: 'Relay',
  endpoints: {'openai': 'https://relay.example/v1'},
  models: ['model', 'model'],
  modelSlots: {'default': 'ignored'},
  uses: {'codex', 'claude'},
);
const _slot = ModelChannel(
  id: 'slot',
  name: 'Slot',
  endpoints: {'anthropic': 'https://slot.example'},
  modelSlots: {'default': 'custom/model'},
  uses: {'codex', 'claude'},
);

void main() {
  test('custom router channels can name their only model with the default slot', () {
    for (final backend in ['codex', 'claude']) {
      final target = ModelChannelTarget(backend: backend, label: backend, many: true);
      bool fits(Map<String, String> endpoints, Map<String, String> slots) => channelCouldServe(
        target,
        endpoints: endpoints,
        transport: 'direct',
        models: const [],
        modelSlots: slots,
      );
      expect(fits(_relay.endpoints, _slot.modelSlots), isTrue);
      expect(fits(_relay.endpoints, {'opus': 'other'}), isFalse);
      expect(fits({'gemini': 'https://g.example'}, _slot.modelSlots), isFalse);
    }
  });

  test('both routers list namespaced models and only fall back to the default slot for empty lists', () {
    const endpoints = {'anthropic': 'a', 'openai': 'o', 'responses': 'r'};
    expect(agentRouterEndpoint('codex', endpoints), 'r');
    expect(agentRouterEndpoint('claude', endpoints), 'a');
    const all = ModelChannels(channels: [
      _relay,
      _slot,
      ModelChannel(id: 'r', name: 'R', endpoints: {'responses': 'https://r.example'}, models: ['model']),
      ModelChannel(id: 'g', name: 'G', endpoints: {'gemini': 'https://g.example'}, models: ['model']),
    ]);
    final codex = codexChannelModelOptions(all);
    final claude = claudeChannelModelOptions(all);
    expect(codex.map((o) => o.id), ['R/model', 'Relay/model', 'Slot/custom/model']);
    expect(claude.map((o) => o.id), ['Relay/model', 'Slot/custom/model', 'R/model']);
    expect([...codex, ...claude].every((o) => o.label == o.id), isTrue);
  });

  test('only the matching signed-in account may reuse learned models when not routed', () async {
    AgentBackendInfo? account;
    ModelChannels? listing;
    final container = ProviderContainer(overrides: [
      agentChatProvider.overrideWithBuild((_, _) => AgentChatView(backendId: 'claude')),
      agentChatDefaultsProvider('claude').overrideWithBuild(
        (_, _) => const AgentChatDefaults(learned: true, model: 'native', models: [_native]),
      ),
      agentBackendsProvider.overrideWith((_) async => AgentBackendsSnapshot(
        backends: [
          const AgentBackendInfo(id: 'codex', label: 'Codex', acp: false, installed: true, oauth: 'ok'),
          ?account,
        ],
        live: const [],
      )),
      modelChannelsProvider.overrideWith((_) async => listing),
    ]);
    addTearDown(container.dispose);
    container.listen(agentChatControlsProvider, (_, _) {});
    AgentSessionCapabilities read() => container.read(agentChatControlsProvider).view.capabilities;
    expect(read().models, isEmpty);
    await container.read(modelChannelsProvider.future);
    await container.read(agentBackendsProvider.future);
    expect(read().models, isEmpty);
    account = const AgentBackendInfo(
      id: 'claude', label: 'Claude', acp: false, installed: true, auth: 'ok', oauth: 'missing',
    );
    await container.refresh(agentBackendsProvider.future);
    expect(read().models, isEmpty);
    account = const AgentBackendInfo(id: 'claude', label: 'Claude', acp: false, installed: true, auth: 'ok');
    await container.refresh(agentBackendsProvider.future);
    expect(read().models, [_native]);
    listing = const ModelChannels(channels: [ModelChannel(id: 'empty', name: 'Empty', uses: {'claude'})]);
    await container.refresh(modelChannelsProvider.future);
    expect(read().models, isEmpty);
    expect(read().model, isNull);
    listing = const ModelChannels(channels: [_slot]);
    await container.refresh(modelChannelsProvider.future);
    expect(read().model, 'Slot/custom/model');
  });

  test('live choices follow channel edits without changing the selected model, effort or speed', () async {
    var listing = const ModelChannels(channels: [_relay]);
    final view = AgentChatView(
      backendId: 'codex',
      session: const AgentLiveSession(key: 'codex/s', backendId: 'codex', sessionId: 's', cwd: '/', status: 'idle'),
      capabilities: const AgentSessionCapabilities(
        model: 'Relay/model', models: [_native], effort: 'xhigh', serviceTier: 'ultrafast',
      ),
    );
    final container = ProviderContainer(overrides: [
      agentChatProvider.overrideWithBuild((_, _) => view),
      modelChannelsProvider.overrideWith((_) async => listing),
      agentBackendsProvider.overrideWith((_) async => null),
    ]);
    addTearDown(container.dispose);
    container.listen(agentChatControlsProvider, (_, _) {});
    AgentChatView read() => container.read(agentChatControlsProvider).view;
    expect(read().capabilities.models, isEmpty);
    await container.read(modelChannelsProvider.future);
    expect(read().capabilities.models.single.id, 'Relay/model');
    listing = const ModelChannels(channels: [_relay, _slot]);
    await container.refresh(modelChannelsProvider.future);
    expect(read().capabilities.models, hasLength(2));
    listing = const ModelChannels(channels: [_slot]);
    await container.refresh(modelChannelsProvider.future);
    expect(read().capabilities.models.single.id, 'Slot/custom/model');
    expect((read().model, read().effort, read().serviceTier), ('Relay/model', 'xhigh', 'ultrafast'));
    listing = const ModelChannels();
    await container.refresh(modelChannelsProvider.future);
    expect(read().capabilities.models, isEmpty);
  });
}
