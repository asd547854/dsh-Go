// Model channels: an API key entered once on the Host and handed to whichever
// agents can use it. The Host keeps them and writes each agent's own store;
// the DSH engine's routes are the App's to write, so giving a channel to DSH
// happens here, while the key is still in hand.

import 'dart:async';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'agent_backend_state.dart' show agentBackendsConnectionProvider;
import 'agent_settings_state.dart';
import 'model_channel_presets.dart';
import 'providers_state.dart';

export 'model_channel_presets.dart';

/// The active Host's channels, the agents they can go to and its gateway;
/// null without a connection that reaches agents, or from a Host that
/// predates channels.
final modelChannelsProvider = FutureProvider.autoDispose<ModelChannels?>((ref) async {
  final connection = ref.watch(agentBackendsConnectionProvider);
  if (connection == null || !connection.client.canReachAgentBackends) return null;
  final channel = connection.client.openAgentChannel();
  try {
    return await channel.modelChannels();
  } on DshRemoteException catch (error) {
    if (error.code == 'agent-backends/unknown-op') return null;
    rethrow;
  } finally {
    unawaited(channel.dispose());
  }
}, retry: (_, _) => null);

/// The DSH engine speaks these; the first one a channel has is the route's.
ProviderApi? dshApiOf(Map<String, String> endpoints) => switch (endpoints) {
  {'openai': final url} when url.isNotEmpty => ProviderApi.openaiCompletions,
  {'anthropic': final url} when url.isNotEmpty => ProviderApi.anthropicMessages,
  {'responses': final url} when url.isNotEmpty => ProviderApi.openaiResponses,
  _ => null,
};

String _dshProtocol(ProviderApi api) => switch (api) {
  ProviderApi.openaiCompletions => 'openai',
  ProviderApi.anthropicMessages => 'anthropic',
  ProviderApi.openaiResponses => 'responses',
};

/// Whether DSH can be given the channel as a route of its own: an address of
/// the person's own, whose models they named. A known service goes into DSH
/// on its own channels page, which asks the service for its models.
bool channelFitsDsh(Map<String, String> endpoints, List<String> models) =>
    presetOfEndpoints(endpoints) == null && dshApiOf(endpoints) != null && models.isNotEmpty;

List<String> _routedModels(ModelChannel channel) =>
    channel.models.isEmpty ? [?channel.modelSlots['default']] : channel.models;

List<AgentOption> _channelModelOptions(ModelChannels? all, String backend) {
  if (all == null) return const [];
  final seen = <String>{};
  final options = <AgentOption>[];
  // Match the Codex router's native-first order without reordering either group.
  bool native(ModelChannel channel) => channel.endpoints['responses']?.trim().isNotEmpty ?? false;
  final channels = backend == 'codex'
      ? all.channels.where(native).followedBy(all.channels.where((channel) => !native(channel)))
      : all.channels;
  for (final channel in channels) {
    if (agentRouterEndpoint(backend, channel.endpoints) == null) continue;
    for (final raw in _routedModels(channel)) {
      final model = raw.trim();
      if (model.isEmpty) continue;
      final id = '${channel.name.trim()}/$model';
      if (seen.add(id)) {
        options.add(AgentOption(id: id, label: id));
      }
    }
  }
  return options;
}

/// All Codex-compatible models from the Host's channels, prefixed with their channel name.
List<AgentOption> codexChannelModelOptions(ModelChannels? all) => _channelModelOptions(all, 'codex');

/// All Claude-compatible models from the Host's channels, prefixed with their channel name.
List<AgentOption> claudeChannelModelOptions(ModelChannels? all) => _channelModelOptions(all, 'claude');

/// Whether Codex is currently configured to use any model channel.
bool codexUsesChannels(ModelChannels? all) =>
    all != null && all.channels.any((channel) => channel.uses.contains('codex'));

/// Whether Claude is currently configured to use any model channel.
bool claudeUsesChannels(ModelChannels? all) =>
    all != null && all.channels.any((channel) => channel.uses.contains('claude'));

/// What the App does to channels on the active Host. Each call opens its own
/// agent channel; the listing is read again after anything that changes it.
class ModelChannelActions {
  ModelChannelActions(this._ref);

  final Ref _ref;

  Future<T> _ask<T>(Future<T> Function(AgentChannel channel) run, {bool changes = true}) async {
    final connection = _ref.read(agentBackendsConnectionProvider);
    if (connection == null) throw const DshTransportException('not connected');
    final channel = connection.client.openAgentChannel();
    try {
      return await run(channel);
    } finally {
      unawaited(channel.dispose());
      if (changes) _ref.invalidate(modelChannelsProvider);
    }
  }

  Future<void> _syncDefaults(AgentChannel channel, {String? codexPreferredModel, String? claudePreferredModel}) async {
    final previous = _ref.read(modelChannelsProvider).value;
    final ModelChannels fresh;
    try {
      fresh = await channel.modelChannels();
    } catch (_) {
      return;
    }
    // An unrelated channel edit must not clear an account's learned models.
    await Future.wait([
      if (previous == null || codexUsesChannels(previous) || codexUsesChannels(fresh))
        _ref.read(agentChatDefaultsProvider('codex').notifier).syncCodexChannelModels(
          fresh,
          preferredModel: codexPreferredModel,
        ),
      if (previous == null || claudeUsesChannels(previous) || claudeUsesChannels(fresh))
        _ref.read(agentChatDefaultsProvider('claude').notifier).syncClaudeChannelModels(
          fresh,
          preferredModel: claudePreferredModel,
        ),
    ]);
  }

  /// Creates a channel (no [id]) or replaces one whole; a null [key] keeps the stored one.
  Future<ModelChannel> save({
    String? id,
    required String name,
    required Map<String, String> endpoints,
    required List<String> models,
    String? key,
    String? piProvider,
    String note = '',
    Map<String, String> modelSlots = const {},
    String authHeader = 'auto',
    Map<String, String> headers = const {},
    Map<String, String> extraEnv = const {},
    String transport = 'gateway',
    List<String> fallbackIds = const [],
  }) => _ask(
    (channel) async {
      final saved = await channel.saveModelChannel(
        id: id,
        name: name,
        endpoints: endpoints,
        models: models,
        key: key,
        piProvider: piProvider,
        note: note,
        modelSlots: modelSlots,
        authHeader: authHeader,
        headers: headers,
        extraEnv: extraEnv,
        transport: transport,
        fallbackIds: fallbackIds,
      );
      await _syncDefaults(channel);
      return saved;
    },
  );

  /// The models the service lists; the Host asks with [key], or with the saved [channelId]'s.
  Future<List<String>> models(
    Map<String, String> endpoints, {
    String? key,
    String? channelId,
    String? authHeader,
    Map<String, String>? headers,
  }) => _ask(
    (channel) =>
        channel.listChannelModels(endpoints, key: key, channelId: channelId, authHeader: authHeader, headers: headers),
    changes: false,
  );

  Future<ModelChannelTestResult> test({
    String? channelId,
    String? protocol,
    String? baseUrl,
    String? key,
    String? model,
    String? authHeader,
    Map<String, String>? headers,
  }) => _ask(
    (channel) => channel.testModelChannel(
      channelId: channelId,
      protocol: protocol,
      baseUrl: baseUrl,
      key: key,
      model: model,
      authHeader: authHeader,
      headers: headers,
    ),
    changes: false,
  );

  /// Hands [channelId] to [backend] or takes it back; for an agent that holds
  /// several at once (pi).
  Future<ModelChannel> use(String id, String backend, {required bool on}) => _ask((channel) async {
    final result = await channel.useModelChannel(id, backend, on: on);
    if (hasAgentRouter(backend)) {
      final first = _routedModels(result).firstOrNull;
      final preferred = on && first != null ? '${result.name.trim()}/${first.trim()}' : null;
      await _syncDefaults(
        channel,
        codexPreferredModel: backend == 'codex' ? preferred : null,
        claudePreferredModel: backend == 'claude' ? preferred : null,
      );
    }
    return result;
  });

  /// Switches [backend] to [channelId], or back to its official sign-in when
  /// null. A Host from before the switch takes the current channel back instead.
  Future<ModelChannelUseResult> switchChannel({required String backend, String? channelId, String? current}) =>
      _ask((channel) async {
        try {
          final result = await channel.switchModelChannel(channelId: channelId, backend: backend);
          await _syncDefaults(channel);
          return result;
        } on DshRemoteException catch (error) {
          if (channelId != null || current == null || error.code != 'agent-backends/bad-request') rethrow;
          await channel.useModelChannel(current, backend, on: false);
          final state = await channel.modelChannels();
          await _syncDefaults(channel);
          return ModelChannelUseResult(state: state);
        }
      });

  Future<AgentGatewayStatus> gatewayStatus() => _ask((channel) => channel.gatewayStatus(), changes: false);

  Future<void> remove(ModelChannel channel) async {
    if (channel.dsh != null) await _dropDshRoute(channel.dsh!);
    await _ask((host) async {
      await host.removeModelChannel(channel.id);
      await _syncDefaults(host);
    });
  }

  /// Gives [channel] to DSH as a route of its own, with [key] (the engine
  /// keeps its keys itself, so it has to be typed for this), or updates the
  /// route it already has.
  Future<ModelChannel> giveToDsh(ModelChannel channel, String key) async {
    final api = dshApiOf(channel.endpoints)!;
    final actions = _ref.read(providerActionsProvider);
    final existing = _dshRoute(channel.dsh);
    final route = await actions.save(
      ProviderDraft(
        name: channel.name,
        api: api,
        baseUrl: normalizeBaseUrl(channel.endpoints[_dshProtocol(api)]!, api),
        apiKey: key,
        // Claude Code's context tag (「[1m]」) is not part of the model's name.
        models: [
          for (final model in channel.models) ProviderModelSpec(id: model.replaceFirst(RegExp(r'\[[^\]]*\]$'), '')),
        ],
      ),
      existing: existing,
    );
    return _ask((host) => host.noteModelChannelDsh(channel.id, route));
  }

  Future<ModelChannel> takeFromDsh(ModelChannel channel) async {
    if (channel.dsh != null) await _dropDshRoute(channel.dsh!);
    return _ask((host) => host.noteModelChannelDsh(channel.id, null));
  }

  CustomProvider? _dshRoute(String? id) =>
      id == null ? null : _ref.read(customProvidersProvider).value?.providers.where((p) => p.id == id).firstOrNull;

  Future<void> _dropDshRoute(String id) async {
    final route = _dshRoute(id);
    if (route != null) await _ref.read(providerActionsProvider).delete(route);
  }
}

final modelChannelActionsProvider = Provider<ModelChannelActions>(ModelChannelActions.new);
