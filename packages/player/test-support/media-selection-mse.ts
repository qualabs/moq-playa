/**
 * Draft-18 SUBSCRIBE/object bytes through a real MoqtPlayer and CmafAssembler.
 * The source records append submissions and models queue leases and exposed
 * timestampOffset cells. It has no native SourceBuffer, playback clock or PCM.
 * Placement observations parse actual assembler/append bytes, not track menus.
 * Each track has its own init, codec and size; by default every output type
 * uses one unchanged init/config across its catalog choices. Like the MSE
 * adapter, appends are discarded under a queue lease, and changeType parses
 * nothing until a test settles it when reconfigurations are deferred.
 */
import { LOCMAF_VERSION, parseLocmafTrackContext, readCmafChunkSamples, serializeLocmafObject } from '@openmoq/locmaf';
import type { MoqtObject } from '@openmoq/transport';
import { CmafAssembler } from '../../browser/src/cmaf-assembler.js';
import { buildChunk, buildInit, SYNC_FLAGS } from '../../locmaf/test-support/cmaf.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { MoqtPlayer } from '../src/player.js';
import type { MoqtPlayerConfig } from '../src/config.js';
import type { MediaReconfigurationError, MediaSourceLike } from '../src/interfaces.js';
import type { MediaSelectionSnapshot } from '../src/player-selection-state.js';
import type { PlayerError } from '../src/errors.js';
import { audioPeer, gate } from './audio-selection.js';

export const mseMediaRefs = {
  catalog: { namespace: ['live', 'mse-program-selection'], name: 'catalog' },
  oldVideo: { namespace: ['program', 'one', 'picture'], name: 'video' },
  oldAudio: { namespace: ['program', 'one', 'sound'], name: 'audio' },
  nextVideo: { namespace: ['program', 'two', 'picture'], name: 'video' },
  nextAudio: { namespace: ['program', 'two', 'sound'], name: 'audio' },
  viewVideo: { namespace: ['program', 'one', 'alternate-picture'], name: 'video' },
} as const;
export type MseMediaKey = Exclude<keyof typeof mseMediaRefs, 'catalog'>;
export type MseMediaType = 'video' | 'audio';
export const mseMediaTracks = {
  oldVideo: { media: 'video', renderGroup: 1, altGroup: 11, alias: 200n, group: 800n, marker: 11 },
  oldAudio: { media: 'audio', renderGroup: 1, altGroup: 21, alias: 201n, group: 70n, marker: 21 },
  nextVideo: { media: 'video', renderGroup: 2, altGroup: 31, alias: 300n, group: 3n, marker: 31 },
  nextAudio: { media: 'audio', renderGroup: 2, altGroup: 41, alias: 301n, group: 901n, marker: 41 },
  viewVideo: { media: 'video', renderGroup: 1, altGroup: 12, alias: 302n, group: 1700n, marker: 51 },
} as const;

export interface MseTrackSpec {
  readonly codec?: string;
  readonly width?: number;
  readonly height?: number;
  readonly trackId?: number;
  readonly timescale?: number;
  /** Exact catalog init bytes; chunks still use the default context when these do not parse. */
  readonly init?: Uint8Array;
}

export interface MseReconfiguration {
  readonly media: MseMediaType;
  readonly codec: string;
  readonly init: Uint8Array;
  /** Install the init and resolve. */
  succeed(): void;
  /** Reject with the buffer untouched, as a native NotSupportedError or a same-MIME quota refusal does. */
  refuse(name?: string): void;
  /** Install the init, end the stream with a decode error and reject. */
  fail(): void;
}

export interface MseMediaAppend {
  readonly media: MseMediaType;
  readonly trackName: string;
  readonly sourceKey: string | undefined;
  readonly group: bigint | undefined;
  readonly bytes: Uint8Array;
  readonly init: Uint8Array;
  readonly timestampOffset: number | undefined;
  readonly decodeTimeUs: bigint;
  readonly presentationTimeUs: bigint;
  readonly marker: number;
  readonly ctoTicks: number;
}

export async function mediaSelectionMseFixture(options: { qualityView?: boolean; timeoutMs?: number; packaging?: 'cmaf' | 'locmaf'; transform?: (object: MoqtObject) => MoqtObject; config?: Partial<MoqtPlayerConfig>;
  tracks?: Partial<Record<MseMediaKey, MseTrackSpec>>; deferChangeType?: boolean;
  canChangeType?: ((media: MseMediaType, codec: string, init?: Uint8Array) => boolean) | null } = {}) {
  const packaging = options.packaging ?? 'cmaf';
  const wire = audioPeer(18), keys = Object.keys(mseMediaTracks) as MseMediaKey[];
  const defaults = {
    video: { codec: 'avc1.640028', width: 640, height: 360, trackId: 11, timescale: 90000 },
    audio: { codec: 'mp4a.40.2', trackId: 21, timescale: 48000 },
  };
  const initFor = (media: MseMediaType, trackId: number, timescale: number) => buildInit({ trackId, timescale,
    handler: media === 'video' ? 'vide' : 'soun', trex: { duration: timescale / 50 } });
  const headers = {
    video: initFor('video', defaults.video.trackId, defaults.video.timescale),
    audio: initFor('audio', defaults.audio.trackId, defaults.audio.timescale),
  };
  const specs = Object.fromEntries(keys.map(key => {
    const media = mseMediaTracks[key].media, spec = options.tracks?.[key] ?? {};
    const base = media === 'video' ? defaults.video : defaults.audio;
    const trackId = spec.trackId ?? base.trackId, timescale = spec.timescale ?? base.timescale;
    const init = spec.init ?? (trackId === base.trackId && timescale === base.timescale ? headers[media] : initFor(media, trackId, timescale));
    let context;
    try { context = parseLocmafTrackContext(init); } catch { context = parseLocmafTrackContext(headers[media]); }
    return [key, { ...base, ...spec, init, context }];
  })) as Record<MseMediaKey, MseTrackSpec & { codec: string; init: Uint8Array; context: ReturnType<typeof parseLocmafTrackContext> }>;
  const inits = Object.fromEntries(keys.map(key => [key, specs[key].init])) as Record<MseMediaKey, Uint8Array>;
  const installed = new Map<MseMediaType, Uint8Array>();
  // Unknown until initialize/first actual onSegment invokes the source setter.
  // No native offset or playhead is invented from a media clock or elapsed time.
  const timestampOffsets = new Map<MseMediaType, number>();
  const appendCalls: MseMediaAppend[] = [], sourceAppends: MseMediaAppend[] = [], heldDiscards: MseMediaAppend[] = [];
  const sourceMutations: Array<{ kind: string; media?: MseMediaType; value?: number; trackName?: string; sourceKey?: string | undefined; codec?: string }> = [];
  const assemblers: CmafAssembler[] = [];
  const segments: Array<{ assembler: number; media: MseMediaType; bytes: Uint8Array; trackName: string;
    sourceKey: string | undefined; group: bigint }> = [];
  const sent: Array<{ key: MseMediaKey; group: bigint; object: bigint; bytes: Uint8Array; rawPresentationTimeUs: bigint }> = [];
  const errors: PlayerError[] = [], selections: MediaSelectionSnapshot[] = [], transportCalls: string[] = [];
  const holds = new Map<MseMediaKey, ReturnType<typeof gate>>();
  const leases = new Set<{ active: boolean; roles: ReadonlySet<MseMediaType> }>();
  const blocked = new Set<MseMediaType>(), changing = new Set<MseMediaType>();
  const reconfigurations: MseReconfiguration[] = [];
  let destroyed = false, ended = false, sourceGeneration = 0, now = 10_000_000;
  const reconfigurationError = (message: string, mutated: boolean, name = 'Error'): MediaReconfigurationError =>
    Object.assign(new Error(message), { name, mutated });
  const source: MediaSourceLike = {
    supportsTrackIdentity: true,
    initialize(config) {
      sourceMutations.push({ kind: 'initialize' });
      for (const media of ['video', 'audio'] as const) if (config[media]) installed.set(media, config[media].initData.slice());
      return true;
    },
    appendChunk(media, bytes, trackName, group, _token, sourceKey) {
      if (destroyed) throw new Error('Append after observable source destruction');
      const init = installed.get(media);
      if (!init) throw new Error(`Append before ${media} initialization`);
      const context = parseLocmafTrackContext(init), read = readCmafChunkSamples(bytes, context);
      const cto = read.effective.compositionTimeOffsets[0] ?? 0, scale = BigInt(context.timescale);
      const decode = read.effective.baseMediaDecodeTime, marker = read.mdat[0];
      if (marker === undefined) throw new Error('Append has no coded payload marker');
      const append = { media, trackName, sourceKey, group, bytes: bytes.slice(), init: init.slice(), timestampOffset: timestampOffsets.get(media),
        decodeTimeUs: decode * 1_000_000n / scale, presentationTimeUs: (decode + BigInt(cto)) * 1_000_000n / scale,
        marker, ctoTicks: cto };
      appendCalls.push(append);
      if (blocked.has(media)) heldDiscards.push(append); else sourceAppends.push(append);
    },
    changeType(media, codec, init) {
      sourceMutations.push({ kind: 'changeType', media, codec });
      if (destroyed || changing.has(media)) {
        return Promise.reject(reconfigurationError(`Observable ${media} reconfiguration is not available`, false));
      }
      changing.add(media);
      const generation = sourceGeneration;
      return new Promise<void>((resolve, reject) => {
        let settled = false;
        const settle = (work: () => void) => {
          if (settled) throw new Error('Observable reconfiguration already settled');
          settled = true;
          if (generation === sourceGeneration) changing.delete(media);
          work();
        };
        const call: MseReconfiguration = { media, codec, init: init.slice(),
          succeed: () => settle(() => { installed.set(media, init.slice()); resolve(); }),
          refuse: (name = 'NotSupportedError') => settle(() => reject(reconfigurationError(name, false, name))),
          fail: () => settle(() => {
            installed.set(media, init.slice()); ended = true;
            sourceMutations.push({ kind: 'endOfStream:decode', media });
            reject(reconfigurationError('Target initialization was rejected', true));
          }) };
        reconfigurations.push(call);
        if (!options.deferChangeType) queueMicrotask(() => call.succeed());
      });
    },
    ...(options.canChangeType === null ? {} : { canChangeType(media: MseMediaType, codec: string, init?: Uint8Array) {
      if (options.canChangeType) return options.canChangeType(media, codec, init);
      if (destroyed || !installed.has(media) || changing.has(media)) return false;
      if (init === undefined) return true;
      try { parseLocmafTrackContext(init); return true; } catch { return false; }
    } }),
    getTimestampOffset: media => timestampOffsets.get(media),
    setTimestampOffset(media, value) {
      sourceMutations.push({ kind: 'setTimestampOffset', media, value }); timestampOffsets.set(media, value);
    },
    // This observable source has no replay index or committed-floor model.
    // Preserve the exact clear scope and accepted queued records unchanged.
    clearTimeline(media, trackName, sourceKey) {
      sourceMutations.push({ kind: 'clearTimeline', media, trackName, sourceKey });
    },
    holdQueuedAppends(mediaTypes) {
      if (mediaTypes.some(media => blocked.has(media))) throw new Error('Observable source output already leased');
      if (mediaTypes.some(media => changing.has(media))) throw new Error('Cannot acquire queues during reconfiguration');
      const generation = sourceGeneration, state = { active: true, roles: new Set(mediaTypes) }; leases.add(state);
      for (const media of mediaTypes) blocked.add(media);
      sourceMutations.push({ kind: 'holdQueuedAppends' });
      const current = () => state.active && !destroyed && generation === sourceGeneration;
      const finish = (discard: boolean) => {
        if (!current()) return;
        if ([...state.roles].some(media => changing.has(media))) throw new Error('Queue reconfiguration is still in progress');
        state.active = false; leases.delete(state);
        for (const media of state.roles) blocked.delete(media);
        sourceMutations.push({ kind: discard ? 'discardQueuedAppends' : 'resumeQueuedAppends' });
      };
      return { get current() { return current(); }, resume() { finish(false); }, discard() { finish(true); } };
    },
    reset() {
      sourceMutations.push({ kind: 'reset' }); sourceGeneration++;
      for (const state of leases) state.active = false;
      leases.clear(); blocked.clear(); changing.clear(); installed.clear(); timestampOffsets.clear();
    },
    endOfStream() { sourceMutations.push({ kind: 'endOfStream' }); },
    destroy() {
      sourceMutations.push({ kind: 'destroy' }); destroyed = true; sourceGeneration++;
      for (const state of leases) state.active = false;
      leases.clear(); blocked.clear(); changing.clear();
    },
    mediaElement: null, onFirstFrame: null, onError: null, onStall: null,
  };
  const catalog = new TextEncoder().encode(JSON.stringify({ version: 1, tracks: keys.map(key => {
    const track = mseMediaTracks[key], ref = mseMediaRefs[key], spec = specs[key];
    return { name: ref.name, namespace: ref.namespace.join('/'), packaging, role: track.media,
      ...(packaging === 'locmaf' ? { locmafVersion: LOCMAF_VERSION } : {}),
      renderGroup: track.renderGroup, altGroup: options.qualityView && key === 'viewVideo' ? 11 : track.altGroup, isLive: true,
      initData: Buffer.from(spec.init).toString('base64'),
      ...(track.media === 'video' ? { codec: spec.codec, width: spec.width, height: spec.height, bitrate: 100000 }
        : { codec: spec.codec, samplerate: 48000, channelConfig: '2', lang: 'en' }) };
  }) }));
  const player = new MoqtPlayer({ url: 'https://mse-program-selection.invalid/live', namespace: mseMediaRefs.catalog.namespace,
    draftVersion: 18, catalogBootstrap: 'subscribe', autoQuality: false, reconnectAttempts: 0,
    connectionTimeoutMs: options.timeoutMs ?? 100, cmafBootstrapTimeoutMs: 0, maxBufferDepth: 2048,
    clock: { now: () => now }, selection: { renderGroup: 1, videoTrack: mseMediaRefs.oldVideo, audioTrack: mseMediaRefs.oldAudio },
    ...options.config,
    createConnection: () => wire.client,
    createTransport: async url => { transportCalls.push(url); return wire.start(); },
    createMediaSource: () => source,
    createCmafAssembler: callbacks => {
      const index = assemblers.length;
      const assembler = new CmafAssembler({ ...callbacks, onSegment(...args) {
        callbacks.onSegment(...args);
        const [media, bytes, trackName, group, , sourceKey] = args;
        segments.push({ assembler: index, media, bytes: bytes.slice(), trackName, sourceKey, group });
      } });
      assemblers.push(assembler); return assembler;
    },
    objectTransform: async object => {
      const key = keys.find(key => mseMediaTracks[key].alias === object.trackAlias);
      if (key) await holds.get(key)?.promise;
      return options.transform?.(object) ?? object;
    },
  });
  player.on('error', event => { errors.push(event.error); });
  player.on('selection_changed', event => { selections.push(event.selection); });
  function chunk(key: MseMediaKey, ptsUs: bigint, object = 0n, ctoUs = 0n) {
    const context = specs[key].context, scale = BigInt(context.timescale);
    if ((ptsUs - ctoUs) * scale % 1_000_000n !== 0n || ctoUs * scale % 1_000_000n !== 0n) throw new Error('Fixture needs exact timestamp ticks');
    return buildChunk({ trackId: context.trackId, bmdt: (ptsUs - ctoUs) * scale / 1_000_000n,
      samples: [{ duration: context.timescale / 50, size: 4, flags: SYNC_FLAGS, cto: Number(ctoUs * scale / 1_000_000n) }],
      mdat: Uint8Array.of(mseMediaTracks[key].marker, Number(object), 3, 4) });
  }
  async function sendBytes(key: MseMediaKey, bytes: Uint8Array, ptsUs: bigint, object = 0n) {
    const group = mseMediaTracks[key].group;
    if (packaging === 'locmaf') bytes = serializeLocmafObject({ kind: 'rawBoxes', boxes: bytes });
    sent.push({ key, group, object, bytes: bytes.slice(), rawPresentationTimeUs: ptsUs });
    await wire.send(mseMediaRefs[key], bytes, group, object); await flush(512);
  }
  function send(key: MseMediaKey, ptsUs: bigint, object = 0n, ctoUs = 0n) { return sendBytes(key, chunk(key, ptsUs, object, ctoUs), ptsUs, object); }
  async function sendOld(ptsUs: bigint, object: bigint) {
    await send('oldVideo', ptsUs, object); await send('oldAudio', ptsUs, object); now += 20000; player.tick(); await flush(512);
  }
  async function destroy() {
    await player.destroy(); for (const held of holds.values()) held.resolve();
    await flush(512); await wire.close();
  }
  try {
    await player.load(); await wire.accept(mseMediaRefs.catalog, 100n); await wire.send(mseMediaRefs.catalog, catalog, 1n);
    await wire.accept(mseMediaRefs.oldVideo, mseMediaTracks.oldVideo.alias); await wire.accept(mseMediaRefs.oldAudio, mseMediaTracks.oldAudio.alias);
    await sendOld(1_000_000_000n, 0n);
  } catch (error) { await destroy(); throw error; }
  return { player, wire, source, headers, inits, installed, timestampOffsets, sourceMutations, appendCalls, sourceAppends, heldDiscards,
    reconfigurations, get ended() { return ended; },
    /** Invalidate every lease as a quota flush does; its roles stay gated. */
    invalidateLeases() { for (const state of leases) state.active = false; },
    assemblers, segments, sent, errors, selections, transportCalls, catalog, chunk, send, sendBytes, sendOld, destroy,
    get runningAssembler() {
      const assembler = assemblers[0]; if (!assembler) throw new Error('No real running assembler'); return assembler;
    },
    accept(key: MseMediaKey) { return wire.accept(mseMediaRefs[key], mseMediaTracks[key].alias); },
    hold(key: MseMediaKey) {
      if (holds.has(key)) throw new Error(`Transform already held for ${key}`);
      const held = gate(); holds.set(key, held); return held.resolve;
    },
  };
}
