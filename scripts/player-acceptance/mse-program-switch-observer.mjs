// @ts-check
import { CmafAssembler } from '@openmoq/browser';
import { readFirstSamplePresentationTime, readMdhdTimescale, readSegmentTimeRanges, readTrexDefaults } from '../../packages/browser/src/mp4-box.js';

/**
 * Fixture-only sensor: one complete CMAF chunk per push, unchanged sample data.
 * Raw PTS is read before the real assembler, then the emitted bytes are matched
 * to the real MSE submission and its update/updateend-backed terminal. A native
 * frame's source PTS is not observable here; the driver separately checks rVFC.
 */
export function observeMseProgramSwitch() {
  /** @typedef {import('./mse-program-switch-observer.mjs').MseProgramSegment} Segment */
  /** @type {Segment[]} */ const segments = [];
  /** @type {import('./mse-program-switch-observer.mjs').MseProgramObserverSnapshot['queues']} */ const queues = [];
  /** @type {import('./mse-program-switch-observer.mjs').MseProgramObserverSnapshot['reconfigurations']} */ const reconfigurations = [];
  /** @type {string[]} */ const failures = [];
  /** @type {Map<Segment, Uint8Array>} */ const payloads = new Map();
  /** @type {Map<object, Segment>} */ const pending = new Map();
  /** @type {WeakSet<object>} */ const completed = new WeakSet();
  /** @type {Set<() => void>} */ const cleanup = new Set();
  let sources = 0, overflow = false, disposed = false, refuseQueue = false, refuseCapability = false, retainedBytes = 0;
  /** @param {import('./mse-program-switch-observer.mjs').MseProgramObserverSnapshot['reconfigurations'][number]} record */
  const reconfigured = record => { if (reconfigurations.length < 32) reconfigurations.push(record); else overflow = true; };
  const fail = /** @param {string} reason */ reason => { if (failures.length < 32) failures.push(reason); else overflow = true; };
  const sameBytes = /** @param {Uint8Array} a @param {Uint8Array} b */ (a, b) =>
    a.length === b.length && a.every((value, index) => value === b[index]);
  const snapshot = () => ({ sources, overflow, failures: [...failures], segments: segments.map(record => ({ ...record })),
    queues: queues.map(record => ({ ...record, roles: [...record.roles] })),
    reconfigurations: reconfigurations.map(record => ({ ...record })) });
  return {
    /** @template {import('../../packages/player/src/interfaces.js').MediaSourceLike} T @param {T} source @returns {T} */
    source(source) {
      if (disposed) throw new Error('MSE program sensor is disposed');
      if (++sources !== 1 || !source.observeAppends || !source.holdQueuedAppends) {
        fail('missing or replaced observable native source'); return source;
      }
      const append = source.appendChunk, hold = source.holdQueuedAppends, change = source.changeType, canChange = source.canChangeType;
      const remove = source.observeAppends(event => {
        if (completed.has(event.token)) { fail('duplicate append terminal'); return; }
        const record = pending.get(event.token);
        if (!record) return;
        pending.delete(event.token);
        completed.add(event.token);
        if (record.state !== 'submitted') { fail('duplicate append terminal'); return; }
        record.state = event.state; record.reason = event.reason; record.completedAtMs = performance.now();
      });
      /** @type {typeof source.appendChunk} */
      const observedAppend = function (...args) {
        if (disposed) return Reflect.apply(append, source, args);
        const [type, bytes, name, group, token, sourceKey] = args;
        const record = [...segments].reverse().find(candidate => {
          const stored = payloads.get(candidate);
          return candidate.state === 'assembled' && candidate.mediaType === type && candidate.trackName === name
            && candidate.sourceKey === (sourceKey ?? null) && candidate.groupId === String(group)
            && stored !== undefined && sameBytes(stored, bytes);
        });
        if (!record) fail('submission without matching assembler bytes');
        const ownedToken = token ?? {};
        if (record) {
          payloads.delete(record); retainedBytes -= bytes.byteLength;
          record.state = 'submitted'; record.submittedAtMs = performance.now();
          const offset = source.getTimestampOffset?.(type);
          record.offset = typeof offset === 'number' && Number.isFinite(offset) ? offset : null;
          if (pending.has(ownedToken) || pending.size >= 256) { overflow = true; fail('append token unavailable'); }
          else pending.set(ownedToken, record);
        }
        // Supply a forensic token only when the engine supplied none. Existing
        // tokens, bytes, labels, source keys and native return values are retained.
        args[4] = ownedToken;
        try { return Reflect.apply(append, source, args); }
        catch (error) {
          pending.delete(ownedToken);
          if (record && record.state === 'submitted') {
            record.state = 'discarded'; record.reason = 'synchronous append throw'; record.completedAtMs = performance.now();
          }
          throw error;
        }
      };
      /** @type {typeof source.holdQueuedAppends} */
      const observedHold = function (...args) {
        if (disposed) return Reflect.apply(hold, source, args);
        const refused = refuseQueue; refuseQueue = false;
        if (queues.length >= 32) overflow = true;
        else queues.push({ timeMs: performance.now(), kind: refused ? 'refused' : 'acquire', roles: [...args[0]] });
        // A deterministic API refusal before acquiring or mutating the native
        // queue. This is a rollback control, not a simulated native splice.
        if (refused) throw new Error('MSE acceptance injected queue acquisition refusal');
        return Reflect.apply(hold, source, args);
      };
      /** @type {NonNullable<typeof source.changeType>} */
      const observedChange = async function (...args) {
        const record = { timeMs: performance.now(), kind: /** @type {const} */ ('changeType'), mediaType: args[0], codec: args[1],
          result: /** @type {'pending' | 'resolved' | 'rejected'} */ ('pending'), mutated: /** @type {boolean | null} */ (null) };
        if (!disposed) reconfigured(record);
        try {
          await Reflect.apply(/** @type {NonNullable<typeof source.changeType>} */ (change), source, args);
          record.result = 'resolved'; record.mutated = true;
        } catch (error) {
          const mutated = typeof error === 'object' && error !== null ? Reflect.get(error, 'mutated') : undefined;
          record.result = 'rejected'; record.mutated = typeof mutated === 'boolean' ? mutated : null;
          throw error;
        }
      };
      /** @type {NonNullable<typeof source.canChangeType>} */
      const observedCanChange = function (...args) {
        if (!disposed && refuseCapability) {
          refuseCapability = false;
          reconfigured({ timeMs: performance.now(), kind: 'capability-refused', mediaType: args[0], codec: args[1], result: 'rejected', mutated: false });
          return false;
        }
        return Reflect.apply(/** @type {NonNullable<typeof source.canChangeType>} */ (canChange), source, args);
      };
      source.appendChunk = observedAppend; source.holdQueuedAppends = observedHold;
      if (change) source.changeType = observedChange;
      if (canChange) source.canChangeType = observedCanChange;
      cleanup.add(() => {
        remove();
        if (source.appendChunk === observedAppend) source.appendChunk = append;
        if (source.holdQueuedAppends === observedHold) source.holdQueuedAppends = hold;
        if (source.changeType === observedChange) source.changeType = change;
        if (source.canChangeType === observedCanChange) source.canChangeType = canChange;
      });
      return source;
    },
    /** @param {Parameters<NonNullable<import('../../packages/player/src/config.js').MoqtPlayerConfig['createCmafAssembler']>>[0]} callbacks */
    createAssembler(callbacks) {
      if (disposed) throw new Error('MSE program sensor is disposed');
      /** @type {Map<'video' | 'audio', { scale: number | null; trex: import('../../packages/browser/src/mp4-box.js').TrexDefaults | undefined }>} */
      const contexts = new Map();
      /** @type {Array<{ type: 'video' | 'audio'; name: string; group: bigint; key: string | undefined; raw: bigint | null }>} */
      const stack = [];
      const assembler = new CmafAssembler({ ...callbacks, onSegment(...args) {
        const [type, bytes, name, group, , key] = args;
        const producing = stack.at(-1), context = contexts.get(type);
        if (disposed) return Reflect.apply(callbacks.onSegment, callbacks, args);
        if (segments.length >= 2048 || retainedBytes + bytes.byteLength > 32 * 1024 * 1024) overflow = true;
        else {
          const ranges = readSegmentTimeRanges(bytes, context?.trex);
          const pts = readFirstSamplePresentationTime(bytes);
          const matched = producing?.type === type && producing.name === name && producing.group === group && producing.key === key;
          if (!matched || producing.raw === null || pts === null || !context?.scale || ranges?.length !== 1) fail('unscorable fixture source/placement');
          /** @type {Segment} */
          const record = { seq: segments.length, mediaType: type, trackName: name, sourceKey: key ?? null, groupId: String(group),
            rawPtsTicks: matched && producing.raw !== null ? String(producing.raw) : null,
            rebasedPtsTicks: pts === null ? null : String(pts), endTicks: ranges?.[0] ? String(ranges[0].endTime) : null,
            timescale: context?.scale ?? null, offset: null, submittedAtMs: null, completedAtMs: null, state: 'assembled', reason: null };
          segments.push(record); payloads.set(record, bytes.slice()); retainedBytes += bytes.byteLength;
        }
        return Reflect.apply(callbacks.onSegment, callbacks, args);
      } });
      const initialize = assembler.setInitSegment, push = assembler.push;
      const observedInit = /** @type {typeof assembler.setInitSegment} */ (function (...args) {
        const [type, bytes] = args;
        contexts.set(type, { scale: readMdhdTimescale(bytes), trex: readTrexDefaults(bytes).values().next().value });
        return Reflect.apply(initialize, assembler, args);
      });
      const observedPush = /** @type {typeof assembler.push} */ (function (...args) {
        const [type, name, group, bytes, , , key] = args;
        stack.push({ type, name, group, key, raw: readFirstSamplePresentationTime(bytes) });
        try { return Reflect.apply(push, assembler, args); }
        finally { stack.pop(); }
      });
      assembler.setInitSegment = observedInit; assembler.push = observedPush;
      cleanup.add(() => {
        if (assembler.setInitSegment === observedInit) assembler.setInitSegment = initialize;
        if (assembler.push === observedPush) assembler.push = push;
      });
      return assembler;
    },
    /** @param {Pick<import('../../packages/playa/src/player.js').Player, 'programs' | 'views' | 'mediaTimelineReference' | 'selectProgram' | 'selectView'>} player */
    pageHooks(player) { return { mseProgramSnapshot: snapshot, armMseQueueRefusal() {
      if (disposed || sources !== 1 || refuseQueue || queues.some(record => record.kind === 'refused')) throw new Error('Queue refusal cannot be armed');
      refuseQueue = true;
    },
    /** @param {'native' | 'capability'} kind */
    armMseReconfigurationRefusal(kind) {
      if (disposed || sources !== 1 || refuseCapability || reconfigurations.some(record => record.kind !== 'changeType')) {
        throw new Error('Reconfiguration refusal cannot be armed');
      }
      if (kind === 'capability') { refuseCapability = true; return; }
      // The SourceBuffer itself refuses the MIME change (MSE §5.2 step 4), so
      // the adapter's own refusal path runs. Restored after its single use.
      const native = SourceBuffer.prototype.changeType;
      const refuse = /** @type {typeof native} */ (function (mime) {
        SourceBuffer.prototype.changeType = native;
        reconfigured({ timeMs: performance.now(), kind: 'native-refused', mediaType: mime.startsWith('video/') ? 'video' : 'audio',
          codec: mime, result: 'rejected', mutated: false });
        throw new DOMException('MSE acceptance injected native changeType refusal', 'NotSupportedError');
      });
      SourceBuffer.prototype.changeType = refuse;
      cleanup.add(() => { if (SourceBuffer.prototype.changeType === refuse) SourceBuffer.prototype.changeType = native; });
    },
    /** @param {'program' | 'view'} mode @param {import('./program-switch.fixture.mjs').ProgramSwitchVariant} variant */
    async selectMseMapped(mode, variant) {
      const target = mode === 'program' ? player.programs.find(item => item.renderGroup === 2)
        : player.views.find(item => item.levels.some(level => level.trackName === variant.tracks.viewVideo.name));
      if (!target) throw new Error('Missing public MSE program/view id');
      let reference = player.mediaTimelineReference;
      const deadline = performance.now() + 5000;
      while (reference === null && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50)); reference = player.mediaTimelineReference;
      }
      if (reference === null || performance.now() >= deadline) throw new Error('No current canonical raw MSE reference');
      const anchors = mode === 'program' ? variant.maps.program : variant.maps.view;
      /** @param {{ sourceTimeUs: string; referenceTimeUs: string }} anchor */
      const parse = anchor => {
        if (!/^\d+$/.test(anchor.sourceTimeUs) || !/^\d+$/.test(anchor.referenceTimeUs)) throw new Error('Invalid application raw map anchor');
        return { sourceTimeUs: BigInt(anchor.sourceTimeUs), referenceTimeUs: BigInt(anchor.referenceTimeUs) };
      };
      const timeline = { id: target.id, track: reference.track, domain: reference.domain,
        observedSourceTimeUs: String(reference.observedSourceTimeUs), anchors };
      const options = { timeline: { kind: /** @type {const} */ ('reference-map'), referenceToken: reference.token,
        video: parse(anchors.video), ...(mode === 'program' ? { audio: parse(variant.maps.program.audio) } : {}) } };
      try {
        if (mode === 'program') await player.selectProgram(target.id, options);
        else await player.selectView(target.id, options);
        return { timeline, refusal: null };
      } catch (error) { return { timeline, refusal: error instanceof Error ? error.message : String(error) }; }
    } }; },
    snapshot,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const restore of cleanup) restore();
      cleanup.clear(); payloads.clear(); pending.clear(); retainedBytes = 0;
    },
  };
}
