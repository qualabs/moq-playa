/** Real request streams and CMAF assembly; observable append calls are not native MSE playback. */
import { expect, it, vi } from 'vitest';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { boxSize } from '../../browser/src/mp4-box.js';
import type { MediaSelectionOptions } from './index.js';
import { buildInit } from '../../locmaf/test-support/cmaf.js';
import { mediaSelectionMseFixture, mseMediaRefs, mseMediaTracks, type MseTrackSpec } from '../test-support/media-selection-mse.js';

type Fixture = Awaited<ReturnType<typeof mediaSelectionMseFixture>>;
const identity = (ref: { name: string; namespace: readonly string[] }) => ({ name: ref.name, namespaceFields: [...ref.namespace] });
const sourceKey = (ref: { name: string; namespace: readonly string[] }) => JSON.stringify([ref.namespace, ref.name]);
function oldIsOwned(f: Fixture) {
  expect(f.player.selection.video).toEqual(identity(mseMediaRefs.oldVideo));
  expect(f.player.selection.audio).toEqual(identity(mseMediaRefs.oldAudio));
  for (const ref of [mseMediaRefs.oldVideo, mseMediaRefs.oldAudio]) expect(f.wire.stopped).not.toContain(f.wire.request(ref).id);
  expect(f.transportCalls).toHaveLength(1); expect(f.wire.transport.closeInfo).toBeUndefined();
}
async function reference(f: Fixture) {
  expect(f.player.mediaTimelineReference).toBeNull(); // arms real source receipt collection
  await f.sendOld(1_000_040_000n, 1n);
  const value = f.player.mediaTimelineReference;
  expect(value).toMatchObject({ track: identity(mseMediaRefs.oldAudio), observedSourceTimeUs: 1_000_040_000n, domain: 'media-time' });
  if (!value) throw new Error('Accepted old media did not produce a reference');
  return value;
}
const nextProgram = { renderGroup: 2, videoTrack: mseMediaRefs.nextVideo, audioTrack: mseMediaRefs.nextAudio } as const;
function maps(referenceToken: object): MediaSelectionOptions {
  return { timeline: { kind: 'reference-map', referenceToken,
    video: { sourceTimeUs: 90_000_000n, referenceTimeUs: 1_000_000_000n },
    audio: { sourceTimeUs: 900_000_000n, referenceTimeUs: 1_000_000_000n } } };
}
function watch(promise: Promise<void>) {
  const state: { status: 'pending' | 'fulfilled' | 'rejected'; error?: unknown } = { status: 'pending' };
  void promise.then(() => { state.status = 'fulfilled'; }, error => { state.status = 'rejected'; state.error = error; });
  return state;
}
async function beginProgram(f: Fixture, holdAudio = false) {
  const current = await reference(f), before = f.player.selection, events = f.selections.length;
  const release = holdAudio ? f.hold('nextAudio') : () => {};
  const selecting = f.player.selectMedia(nextProgram, maps(current.token)), state = watch(selecting);
  await flush(512);
  // An early unsupported-capability refusal must fail here as an assertion,
  // before any attempt to accept a request which was never issued.
  expect(state.status, String(state.error)).toBe('pending');
  return { current, before, events, release, selecting, state };
}
function noTargetAppend(f: Fixture) {
  expect(f.appendCalls.filter(append => [31, 41, 51].includes(append.marker))).toEqual([]);
}
async function oldStillSubmits(f: Fixture, ptsUs = 1_000_060_000n, object = 2n) {
  const count = f.appendCalls.length;
  await f.sendOld(ptsUs, object);
  expect(f.appendCalls).toHaveLength(count + 2);
  expect(f.appendCalls.slice(-2).map(append => [append.media, append.marker, append.presentationTimeUs]))
    .toEqual([['video', 11, ptsUs - 1_000_000_000n], ['audio', 21, ptsUs - 1_000_000_000n]]);
  expect(f.appendCalls.slice(-2).map(append => [append.trackName, append.sourceKey])).toEqual([
    [mseMediaRefs.oldVideo.name, sourceKey(mseMediaRefs.oldVideo)], [mseMediaRefs.oldAudio.name, sourceKey(mseMediaRefs.oldAudio)],
  ]);
  oldIsOwned(f);
}
function oldPhysicalStateRetained(f: Fixture, reconfigurations = 0) {
  expect(f.installed.get('video')).toEqual(f.headers.video); expect(f.installed.get('audio')).toEqual(f.headers.audio);
  expect(f.sourceMutations.filter(event => ['reset', 'destroy'].includes(event.kind))).toEqual([]);
  expect(f.sourceMutations.filter(event => event.kind === 'changeType')).toHaveLength(reconfigurations);
}

it('starts exact-tuple old A/V through real same-config CMAF assembly and recorded source offsets', async () => {
  const f = await mediaSelectionMseFixture();
  try {
    oldIsOwned(f);
    expect(f.wire.requests.map(({ name, namespace }) => ({ name, namespace }))).toEqual([
      mseMediaRefs.catalog, mseMediaRefs.oldVideo, mseMediaRefs.oldAudio,
    ]);
    expect(f.assemblers).toHaveLength(1);
    expect(f.sourceAppends.map(append => [append.media, append.marker, append.presentationTimeUs, append.timestampOffset]))
      .toEqual([['video', mseMediaTracks.oldVideo.marker, 0n, 0], ['audio', mseMediaTracks.oldAudio.marker, 0n, 0]]);
    expect(f.segments.map(segment => segment.bytes)).toEqual(f.sourceAppends.map(append => append.bytes));
    expect(f.timestampOffsets).toEqual(new Map([['video', 0], ['audio', 0]]));
    expect(f.sourceMutations.filter(event => event.kind === 'setTimestampOffset')).toEqual([
      { kind: 'setTimestampOffset', media: 'video', value: 0 }, { kind: 'setTimestampOffset', media: 'audio', value: 0 },
    ]);
    expect(f.runningAssembler.capturePresentationPlacement('audio')?.toRebasedTimeUs(1_000_000_000n))
      .toEqual({ numerator: 0n, denominator: 1n });
    expect(f.errors).toEqual([]); expect(f.wire.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it('captures the canonical raw reference only from accepted old media while later old appends continue', async () => {
  const f = await mediaSelectionMseFixture();
  try {
    const current = await reference(f), placement = f.runningAssembler.capturePresentationPlacement('audio');
    expect(placement?.toRebasedTimeUs(current.observedSourceTimeUs)).toEqual({ numerator: 40000n, denominator: 1n });
    await f.sendOld(1_000_060_000n, 2n);
    expect(f.player.mediaTimelineReference?.token).toBe(current.token);
    expect(f.sourceAppends.slice(-2).map(append => [append.media, append.marker, append.presentationTimeUs]))
      .toEqual([['video', mseMediaTracks.oldVideo.marker, 60000n], ['audio', mseMediaTracks.oldAudio.marker, 60000n]]);
    oldIsOwned(f); expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it('passes the runtime source identity to old media assembly and appends without changing human track names', async () => {
  const f = await mediaSelectionMseFixture();
  try {
    expect(f.source.supportsTrackIdentity).toBe(true); expect(f.runningAssembler.supportsTrackIdentity).toBe(true);
    for (const [marker, ref] of [[11, mseMediaRefs.oldVideo], [21, mseMediaRefs.oldAudio]] as const) {
      const append = f.appendCalls.find(append => append.marker === marker);
      expect(append?.trackName).toBe(ref.name);
      expect.soft(append?.sourceKey).toBe(sourceKey(ref));
      const segment = f.segments.find(segment => segment.media === (marker === 11 ? 'video' : 'audio'));
      expect(segment?.trackName).toBe(ref.name);
      expect.soft(segment?.sourceKey).toBe(sourceKey(ref));
    }
    oldIsOwned(f); expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it('adopts same-init MSE A/V namespace tuples together with distinct raw PTS placed on the continuing element timeline', async () => {
  const f = await mediaSelectionMseFixture();
  try {
    const operation = await beginProgram(f, true);
    await f.accept('nextVideo'); await f.accept('nextAudio');
    expect(f.wire.request(mseMediaRefs.nextVideo)).toMatchObject(mseMediaRefs.nextVideo);
    expect(f.wire.request(mseMediaRefs.nextAudio)).toMatchObject(mseMediaRefs.nextAudio);
    await f.send('nextVideo', 90_080_000n, 0n, 40_000n); await f.send('nextAudio', 900_080_000n, 0n, 10_000n);
    expect(operation.state.status).toBe('pending'); noTargetAppend(f); oldPhysicalStateRetained(f);
    await oldStillSubmits(f);
    operation.release(); await flush(512);
    expect(operation.state.status, String(operation.state.error)).toBe('fulfilled'); await operation.selecting;
    expect(f.player.selection.video).toEqual(identity(mseMediaRefs.nextVideo));
    expect(f.player.selection.audio).toEqual(identity(mseMediaRefs.nextAudio));
    expect(f.player.selection.revision).toBe(operation.before.revision + 1);
    expect(f.selections.slice(operation.events)).toEqual([f.player.selection]);
    const video = f.sourceAppends.find(append => append.marker === 31), audio = f.sourceAppends.find(append => append.marker === 41);
    expect(video).toMatchObject({ media: 'video', trackName: mseMediaRefs.nextVideo.name, sourceKey: sourceKey(mseMediaRefs.nextVideo),
      presentationTimeUs: 80000n, decodeTimeUs: 40000n, ctoTicks: 3600, timestampOffset: 0 });
    expect(audio).toMatchObject({ media: 'audio', trackName: mseMediaRefs.nextAudio.name, sourceKey: sourceKey(mseMediaRefs.nextAudio),
      presentationTimeUs: 80000n, decodeTimeUs: 70000n, ctoTicks: 480, timestampOffset: 0 });
    expect(f.sent.filter(input => input.key === 'nextVideo' || input.key === 'nextAudio').map(input => input.rawPresentationTimeUs))
      .toEqual([90_080_000n, 900_080_000n]);
    expect(f.segments.some(segment => segment.bytes.every((value, index) => value === video?.bytes[index]) && segment.bytes.length === video?.bytes.length)).toBe(true);
    for (const ref of [mseMediaRefs.oldVideo, mseMediaRefs.oldAudio]) expect(f.wire.stopped).toContain(f.wire.request(ref).id);
    expect(f.transportCalls).toHaveLength(1); expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it('maps an MSE view using the adopted reference while retaining the exact audio owner and its request', async () => {
  const f = await mediaSelectionMseFixture();
  try {
    const current = await reference(f), before = f.player.selection, events = f.selections.length;
    const selecting = f.player.selectMedia({ videoTrack: mseMediaRefs.viewVideo }, { timeline: {
      kind: 'reference-map', referenceToken: current.token, video: { sourceTimeUs: 700_000_000n, referenceTimeUs: 1_000_000_000n } } });
    const state = watch(selecting); await flush(512); expect(state.status, String(state.error)).toBe('pending');
    await f.accept('viewVideo'); await f.send('oldAudio', 1_000_080_000n, 2n); await f.send('viewVideo', 700_080_000n, 0n, 40_000n);
    await flush(512); expect(state.status, String(state.error)).toBe('fulfilled'); await selecting;
    expect(f.player.selection.video).toEqual(identity(mseMediaRefs.viewVideo));
    expect(f.player.selection.audio).toEqual(before.audio);
    expect(f.sourceAppends.at(-1)).toMatchObject({ marker: 51, trackName: mseMediaRefs.viewVideo.name,
      sourceKey: sourceKey(mseMediaRefs.viewVideo), presentationTimeUs: 80000n, decodeTimeUs: 40000n, timestampOffset: 0 });
    expect(f.sourceAppends.filter(append => append.media === 'audio').at(-1)).toMatchObject({ marker: 21,
      trackName: mseMediaRefs.oldAudio.name, sourceKey: sourceKey(mseMediaRefs.oldAudio), presentationTimeUs: 80000n });
    expect(f.wire.requests.filter(request => request.name === mseMediaRefs.oldAudio.name
      && JSON.stringify(request.namespace) === JSON.stringify(mseMediaRefs.oldAudio.namespace))).toHaveLength(1);
    expect(f.wire.requests).toHaveLength(4); expect(f.wire.stopped).not.toContain(f.wire.request(mseMediaRefs.oldAudio).id);
    expect(f.selections.slice(events)).toEqual([f.player.selection]); expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it('keeps both old outputs when ready target video is followed by an unaccepted audio request refusal', async () => {
  const f = await mediaSelectionMseFixture();
  try {
    const operation = await beginProgram(f);
    await f.accept('nextVideo'); await f.send('nextVideo', 90_080_000n, 0n, 40_000n);
    expect(operation.state.status).toBe('pending'); noTargetAppend(f); oldPhysicalStateRetained(f);
    await oldStillSubmits(f);
    await f.wire.reject(mseMediaRefs.nextAudio); await flush(512);
    await expect(operation.selecting).rejects.toThrow();
    expect(f.player.selection).toEqual(operation.before); expect(f.selections).toHaveLength(operation.events);
    noTargetAppend(f); oldPhysicalStateRetained(f); expect(f.heldDiscards).toEqual([]);
    await oldStillSubmits(f, 1_000_080_000n, 3n); expect(f.errors.some(error => error.severity === 'fatal')).toBe(false);
  } finally { await f.destroy(); }
});

it('does not adopt accepted but incomplete target audio and retains both old outputs at the preparation deadline', async () => {
  vi.useFakeTimers(); let f: Fixture | undefined;
  try {
    f = await mediaSelectionMseFixture({ timeoutMs: 100 });
    const operation = await beginProgram(f);
    await f.accept('nextVideo'); await f.accept('nextAudio'); await f.send('nextVideo', 90_080_000n, 0n, 40_000n);
    const audio = f.chunk('nextAudio', 900_080_000n, 0n, 10_000n);
    await f.sendBytes('nextAudio', audio.subarray(0, boxSize(audio, 0)), 900_080_000n);
    expect(operation.state.status).toBe('pending'); noTargetAppend(f); oldPhysicalStateRetained(f);
    await oldStillSubmits(f); await vi.advanceTimersByTimeAsync(99); expect(operation.state.status).toBe('pending');
    await vi.advanceTimersByTimeAsync(1); await expect(operation.selecting).rejects.toThrow(/timed out/i);
    expect(f.player.selection).toEqual(operation.before); expect(f.selections).toHaveLength(operation.events);
    noTargetAppend(f); oldPhysicalStateRetained(f); expect(f.heldDiscards).toEqual([]);
    await oldStillSubmits(f, 1_000_080_000n, 3n);
  } finally { await f?.destroy(); vi.useRealTimers(); }
});

it.each(['native offset', 'assembler placement'] as const)('invalidates captured %s before held target media can adopt', async invalidation => {
  const f = await mediaSelectionMseFixture();
  try {
    const operation = await beginProgram(f, true);
    const placement = f.runningAssembler.capturePresentationPlacement('audio');
    expect(placement).not.toBeNull(); expect(f.source.getTimestampOffset?.('audio')).toBe(0);
    await f.accept('nextVideo'); await f.accept('nextAudio');
    await f.send('nextVideo', 90_080_000n, 0n, 40_000n); await f.send('nextAudio', 900_080_000n, 0n, 10_000n);
    expect(operation.state.status).toBe('pending'); noTargetAppend(f);
    if (invalidation === 'native offset') f.timestampOffsets.set('audio', 0.25);
    else {
      f.runningAssembler.setPresentationPlacement('audio', { sourceTimeUs: 1_000_000_000n, rebasedTimeUs: { numerator: 0n, denominator: 1n } });
      expect(f.runningAssembler.capturePresentationPlacement('audio')).toBeNull();
    }
    operation.release(); await flush(512); await expect(operation.selecting).rejects.toThrow();
    expect(f.player.selection).toEqual(operation.before); expect(f.selections).toHaveLength(operation.events);
    noTargetAppend(f); oldPhysicalStateRetained(f); await oldStillSubmits(f);
    if (invalidation === 'native offset') expect(f.source.getTimestampOffset?.('audio')).toBe(0.25);
    else expect(f.runningAssembler.capturePresentationPlacement('audio')?.token).not.toBe(placement?.token);
    expect(f.errors.some(error => error.severity === 'fatal')).toBe(false);
  } finally { await f.destroy(); }
});

const retypedView = { codec: 'avc1.64001f', width: 1280, height: 720, trackId: 12 } as const;
function viewMap(referenceToken: object): MediaSelectionOptions {
  return { timeline: { kind: 'reference-map', referenceToken, video: { sourceTimeUs: 700_000_000n, referenceTimeUs: 1_000_000_000n } } };
}
async function beginView(f: Fixture, options: Omit<MediaSelectionOptions, 'timeline'> = {}) {
  const current = await reference(f), before = f.player.selection, events = f.selections.length;
  const selecting = f.player.selectMedia({ videoTrack: mseMediaRefs.viewVideo }, { ...viewMap(current.token), ...options });
  const state = watch(selecting); await flush(512);
  expect(state.status, String(state.error)).toBe('pending');
  await f.accept('viewVideo');
  return { current, before, events, selecting, state };
}
const mutations = (f: Fixture, from: number) => f.sourceMutations.slice(from)
  .filter(event => event.kind !== 'clearTimeline').map(event => [event.kind, event.media, event.codec ?? event.value]);
const markers = (appends: readonly { marker: number; presentationTimeUs: bigint }[], marker: number) =>
  appends.filter(append => append.marker === marker).map(append => append.presentationTimeUs);
function adoptedView(f: Fixture) {
  expect(f.player.selection.video).toEqual(identity(mseMediaRefs.viewVideo));
  expect(f.installed.get('video')).toEqual(f.inits.viewVideo);
  expect(f.timestampOffsets.get('video')).toBe(0);
  expect(f.errors).toEqual([]);
}

it('holds, reconfigures and then appends the first keyframe of a view with another codec, size and init', async () => {
  const f = await mediaSelectionMseFixture({ tracks: { viewVideo: retypedView }, deferChangeType: true });
  try {
    const operation = await beginView(f), mark = f.sourceMutations.length;
    await f.send('viewVideo', 700_080_000n, 0n, 40_000n);
    expect(operation.state.status).toBe('pending'); noTargetAppend(f);
    expect(mutations(f, mark)).toEqual([['holdQueuedAppends', undefined, undefined], ['changeType', 'video', retypedView.codec]]);
    expect(f.reconfigurations.map(call => [call.media, call.codec, call.init])).toEqual([['video', retypedView.codec, f.inits.viewVideo]]);
    f.reconfigurations[0]!.succeed(); await flush(512);
    expect(operation.state.status, String(operation.state.error)).toBe('fulfilled'); await operation.selecting;
    adoptedView(f);
    expect(mutations(f, mark).slice(2)).toEqual([['setTimestampOffset', 'video', 0], ['discardQueuedAppends', undefined, undefined]]);
    expect(f.sourceAppends.at(-1)).toMatchObject({ marker: 51, init: f.inits.viewVideo, sourceKey: sourceKey(mseMediaRefs.viewVideo),
      presentationTimeUs: 80000n, decodeTimeUs: 40000n, timestampOffset: 0 });
    expect(f.selections.slice(operation.events)).toEqual([f.player.selection]);
    expect(f.heldDiscards).toEqual([]);
  } finally { await f.destroy(); }
});

it('appends target media staged during the reconfiguration after its keyframe, in order, and drops held old video', async () => {
  const f = await mediaSelectionMseFixture({ tracks: { viewVideo: retypedView }, deferChangeType: true });
  try {
    const operation = await beginView(f);
    await f.send('viewVideo', 700_080_000n, 0n, 40_000n);
    const before = f.appendCalls.length;
    await f.send('viewVideo', 700_100_000n, 1n, 40_000n); await f.send('viewVideo', 700_120_000n, 2n, 40_000n);
    await f.sendOld(1_000_080_000n, 2n);
    expect(f.appendCalls.slice(before).map(append => [append.media, append.marker])).toEqual([['audio', 21]]);
    f.reconfigurations[0]!.succeed(); await flush(512); await operation.selecting;
    adoptedView(f);
    expect(markers(f.sourceAppends, 51)).toEqual([80000n, 100000n, 120000n]);
    expect(f.appendCalls.slice(before).filter(append => append.media === 'video').every(append => append.marker === 51)).toBe(true);
    await f.send('viewVideo', 700_140_000n, 3n, 40_000n);
    expect(f.sourceAppends.at(-1)).toMatchObject({ marker: 51, presentationTimeUs: 140000n, init: f.inits.viewVideo });
  } finally { await f.destroy(); }
});

it('appends only the target init for a view with the same codec and size but another init', async () => {
  const f = await mediaSelectionMseFixture({ tracks: { viewVideo: { trackId: 12 } }, deferChangeType: true });
  try {
    const operation = await beginView(f);
    await f.send('viewVideo', 700_080_000n, 0n, 40_000n);
    expect(f.reconfigurations.map(call => [call.media, call.codec, call.init])).toEqual([['video', 'avc1.640028', f.inits.viewVideo]]);
    f.reconfigurations[0]!.succeed(); await flush(512); await operation.selecting;
    adoptedView(f);
    expect(f.sourceAppends.at(-1)).toMatchObject({ marker: 51, init: f.inits.viewVideo, presentationTimeUs: 80000n });
  } finally { await f.destroy(); }
});

it('places the first sample of a target with another media timescale at the mapped time', async () => {
  const f = await mediaSelectionMseFixture({ tracks: { viewVideo: { ...retypedView, timescale: 30000 } } });
  try {
    const operation = await beginView(f);
    await f.send('viewVideo', 700_080_000n, 0n, 40_000n); await flush(512); await operation.selecting;
    adoptedView(f);
    expect(f.sourceAppends.at(-1)).toMatchObject({ marker: 51, presentationTimeUs: 80000n, decodeTimeUs: 40000n, ctoTicks: 1200 });
  } finally { await f.destroy(); }
});

it('reconfigures back to the old init on a second view switch after a retype', async () => {
  const f = await mediaSelectionMseFixture({ tracks: { viewVideo: retypedView } });
  try {
    const operation = await beginView(f);
    await f.send('viewVideo', 700_080_000n, 0n, 40_000n); await flush(512); await operation.selecting;
    adoptedView(f);
    await f.send('oldAudio', 1_000_100_000n, 3n);
    const current = f.player.mediaTimelineReference;
    if (!current) throw new Error('No reference after the first switch');
    const back = f.player.selectMedia({ videoTrack: mseMediaRefs.oldVideo }, { timeline: { kind: 'reference-map',
      referenceToken: current.token, video: { sourceTimeUs: 1_000_000_000n, referenceTimeUs: 1_000_000_000n } } });
    const state = watch(back); await flush(512); expect(state.status, String(state.error)).toBe('pending');
    await flush(256); const request = f.wire.requests.at(-1)!;
    expect(request).toMatchObject(mseMediaRefs.oldVideo);
    await f.wire.server.acceptSubscribe(request.id, 400n); await flush(256);
    const stream = await f.wire.server.openSubgroup(400n, 900n, 0n, { publisherPriority: 128, hasExtensions: false });
    await f.wire.server.sendObject(stream, 0n, f.chunk('oldVideo', 1_000_200_000n, 0n)); await flush(512);
    expect(state.status, String(state.error)).toBe('fulfilled'); await back;
    expect(f.reconfigurations.map(call => [call.codec, call.init])).toEqual([
      [retypedView.codec, f.inits.viewVideo], ['avc1.640028', f.inits.oldVideo]]);
    expect(f.installed.get('video')).toEqual(f.inits.oldVideo);
    expect(f.sourceAppends.at(-1)).toMatchObject({ marker: 11, init: f.inits.oldVideo, presentationTimeUs: 200000n });
    expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it.each([
  ['two video tracks', /exactly one trak/, () => ({ init: buildInit({ trackId: 12, timescale: 90000, handler: 'vide', extraTraks: 1 }) })],
  ['a sample entry that does not match the codec', /does not match its catalog codec/, () => ({ codec: 'hvc1.1.6.L93.90' })],
  ['a truncated moov', /LOCMAF section 6/, () => {
    const init = buildInit({ trackId: 12, timescale: 90000, handler: 'vide' }); return { init: init.subarray(0, init.length - 9) };
  }],
  ['a sound track in its video init', /has no video track/, () => ({ init: buildInit({ trackId: 12, timescale: 48000, handler: 'soun' }) })],
  ['canChangeType refusing', /decoder metadata/, () => retypedView, () => false],
  ['no canChangeType', /decoder metadata/, () => retypedView, null],
] as Array<[string, RegExp, () => MseTrackSpec, (() => boolean) | null | undefined]>)('refuses a view with %s before any reconfiguration while old video continues', async (_name, reason, spec, canChangeType) => {
  const f = await mediaSelectionMseFixture({ tracks: { viewVideo: spec() }, ...(canChangeType !== undefined ? { canChangeType } : {}) });
  try {
    const current = await reference(f), before = f.player.selection, events = f.selections.length;
    const selecting = f.player.selectMedia({ videoTrack: mseMediaRefs.viewVideo }, viewMap(current.token)), state = watch(selecting);
    await flush(512);
    if (state.status === 'pending') {
      await f.accept('viewVideo'); await f.send('viewVideo', 700_080_000n, 0n, 40_000n); await flush(512);
    }
    await expect(selecting).rejects.toThrow(reason);
    expect(f.reconfigurations).toEqual([]);
    expect(f.sourceMutations.filter(event => event.kind === 'changeType')).toEqual([]);
    expect(f.player.selection).toEqual(before); expect(f.selections).toHaveLength(events);
    noTargetAppend(f); oldPhysicalStateRetained(f); await oldStillSubmits(f, 1_000_080_000n, 2n);
    expect(f.errors.some(error => error.severity === 'fatal')).toBe(false);
  } finally { await f.destroy(); }
});

it.each(['NotSupportedError', 'QuotaExceededError'])('keeps old video playing without a new init when the reconfiguration is refused with %s', async name => {
  const f = await mediaSelectionMseFixture({ tracks: { viewVideo: retypedView }, deferChangeType: true });
  try {
    const operation = await beginView(f);
    await f.send('viewVideo', 700_080_000n, 0n, 40_000n);
    const before = f.appendCalls.length, mark = f.sourceMutations.length;
    await f.sendOld(1_000_080_000n, 2n); await f.sendOld(1_000_100_000n, 3n);
    expect(f.appendCalls.slice(before).map(append => append.marker)).toEqual([21, 21]);
    f.reconfigurations[0]!.refuse(name); await flush(512);
    await expect(operation.selecting).rejects.toThrow(name);
    expect(mutations(f, mark)).toEqual([['resumeQueuedAppends', undefined, undefined]]);
    expect(markers(f.appendCalls.slice(before), 11)).toEqual([80000n, 100000n]);
    expect(f.appendCalls.slice(before).filter(append => append.marker === 11).map(append => append.init)).toEqual([f.inits.oldVideo, f.inits.oldVideo]);
    expect(f.heldDiscards).toEqual([]);
    expect(f.player.selection).toEqual(operation.before); expect(f.selections).toHaveLength(operation.events);
    noTargetAppend(f); oldPhysicalStateRetained(f, 1);
    await oldStillSubmits(f, 1_000_120_000n, 4n);
    expect(f.errors.some(error => error.severity === 'fatal')).toBe(false);
  } finally { await f.destroy(); }
});

it('fails playback when audio refuses after video was reconfigured in a program switch', async () => {
  const f = await mediaSelectionMseFixture({ tracks: { nextVideo: retypedView, nextAudio: { trackId: 41 } }, deferChangeType: true });
  try {
    const operation = await beginProgram(f);
    await f.accept('nextVideo'); await f.accept('nextAudio');
    await f.send('nextVideo', 90_080_000n, 0n, 40_000n); await f.send('nextAudio', 900_080_000n, 0n, 10_000n);
    expect(f.reconfigurations.map(call => call.media)).toEqual(['video']);
    f.reconfigurations[0]!.succeed(); await flush(512);
    expect(f.reconfigurations.map(call => call.media)).toEqual(['video', 'audio']);
    f.reconfigurations[1]!.refuse(); await flush(512);
    await expect(operation.selecting).rejects.toThrow();
    expect(f.errors.some(error => error.severity === 'fatal')).toBe(true);
    expect(f.sourceMutations.some(event => event.kind === 'resumeQueuedAppends')).toBe(false);
    expect(f.reconfigurations).toHaveLength(2);
  } finally { await f.destroy(); }
});

it('fails playback without an undo when the target init is rejected after the buffer changed', async () => {
  const f = await mediaSelectionMseFixture({ tracks: { viewVideo: retypedView }, deferChangeType: true });
  try {
    const operation = await beginView(f);
    await f.send('viewVideo', 700_080_000n, 0n, 40_000n);
    f.reconfigurations[0]!.fail(); await flush(512);
    await expect(operation.selecting).rejects.toThrow();
    expect(f.ended).toBe(true);
    expect(f.errors.some(error => error.severity === 'fatal')).toBe(true);
    expect(f.reconfigurations).toHaveLength(1);
    expect(f.sourceMutations.some(event => event.kind === 'resumeQueuedAppends')).toBe(false);
    noTargetAppend(f);
  } finally { await f.destroy(); }
});

it('fails playback when a quota flush invalidates the queue lease during the reconfiguration', async () => {
  const f = await mediaSelectionMseFixture({ tracks: { viewVideo: retypedView }, deferChangeType: true });
  try {
    const operation = await beginView(f);
    await f.send('viewVideo', 700_080_000n, 0n, 40_000n);
    f.invalidateLeases(); f.reconfigurations[0]!.succeed(); await flush(512);
    await expect(operation.selecting).rejects.toThrow(/append ownership/);
    expect(f.errors.some(error => error.severity === 'fatal')).toBe(true);
    noTargetAppend(f);
  } finally { await f.destroy(); }
});

it('ignores cancellation and the preparation deadline once the reconfiguration has started', async () => {
  vi.useFakeTimers(); let f: Fixture | undefined;
  try {
    f = await mediaSelectionMseFixture({ tracks: { viewVideo: retypedView }, deferChangeType: true, timeoutMs: 100 });
    const controller = new AbortController();
    const operation = await beginView(f, { signal: controller.signal });
    await f.send('viewVideo', 700_080_000n, 0n, 40_000n);
    controller.abort(); await vi.advanceTimersByTimeAsync(500);
    expect(operation.state.status).toBe('pending');
    f.reconfigurations[0]!.succeed(); await flush(512);
    expect(operation.state.status, String(operation.state.error)).toBe('fulfilled'); await operation.selecting;
    adoptedView(f);
  } finally { await f?.destroy(); vi.useRealTimers(); }
});

it('rejects a cancellation before adoption without reconfiguring', async () => {
  const f = await mediaSelectionMseFixture({ tracks: { viewVideo: retypedView }, deferChangeType: true });
  try {
    const controller = new AbortController();
    const operation = await beginView(f, { signal: controller.signal });
    controller.abort(); await flush(512);
    await expect(operation.selecting).rejects.toThrow(/cancelled/);
    expect(f.reconfigurations).toEqual([]); noTargetAppend(f); oldPhysicalStateRetained(f);
    await oldStillSubmits(f, 1_000_080_000n, 2n);
  } finally { await f.destroy(); }
});

it.each(['completes', 'is refused while the adapter still waits on an in-flight append'] as const)(
  'finishes the selection before a session GOAWAY migrates when the reconfiguration %s', async outcome => {
    const f = await mediaSelectionMseFixture({ tracks: { viewVideo: retypedView }, deferChangeType: true });
    try {
      const operation = await beginView(f);
      await f.send('viewVideo', 700_080_000n, 0n, 40_000n);
      await f.wire.goaway('https://mse-program-selection.invalid/replacement'); await flush(512);
      expect(operation.state.status).toBe('pending');
      expect(f.transportCalls).toHaveLength(1);
      if (outcome === 'completes') {
        f.reconfigurations[0]!.succeed(); await flush(512);
        expect(operation.state.status, String(operation.state.error)).toBe('fulfilled');
        expect(f.player.selection.video).toEqual(identity(mseMediaRefs.viewVideo));
      } else {
        f.reconfigurations[0]!.refuse('Error'); await flush(512);
        await expect(operation.selecting).rejects.toThrow();
        expect(f.player.selection).toEqual(operation.before);
      }
      expect(f.errors.some(error => error.severity === 'fatal')).toBe(false);
      expect(f.transportCalls).toEqual(['https://mse-program-selection.invalid/live', 'https://mse-program-selection.invalid/replacement']);
    } finally { await f.destroy(); }
  });

it('keeps staging target media past the preparation cap while the reconfiguration is pending', async () => {
  const f = await mediaSelectionMseFixture({ tracks: { viewVideo: retypedView }, deferChangeType: true,
    config: { maxBufferDepth: 2048 } });
  try {
    const operation = await beginView(f);
    await f.send('viewVideo', 700_080_000n, 0n, 40_000n);
    for (let object = 1n; object <= 110n; object++) await f.send('viewVideo', 700_080_000n + object * 20_000n, object, 40_000n);
    expect(operation.state.status).toBe('pending');
    f.reconfigurations[0]!.succeed(); await flush(512);
    expect(operation.state.status, String(operation.state.error)).toBe('fulfilled');
    expect(markers(f.sourceAppends, 51)).toHaveLength(111);
  } finally { await f.destroy(); }
});

it('restores the adopted view init and codec when a later rendition switch in that view fails', async () => {
  const f = await mediaSelectionMseFixture({ tracks: { viewVideo: retypedView }, deferChangeType: true });
  try {
    const low = { name: 'video', namespace: ['program', 'one', 'alternate-picture-low'] };
    const lowInit = buildInit({ trackId: 12, timescale: 30000, handler: 'vide', trex: { duration: 600 } });
    const catalog = JSON.parse(new TextDecoder().decode(f.catalog)) as { tracks: Array<Record<string, unknown>> };
    const view = catalog.tracks.find(track => track.namespace === mseMediaRefs.viewVideo.namespace.join('/'))!;
    catalog.tracks.push({ ...view, namespace: low.namespace.join('/'), codec: 'avc1.640015', width: 320, height: 180,
      bitrate: 50_000, initData: Buffer.from(lowInit).toString('base64') });
    await f.wire.send(mseMediaRefs.catalog, new TextEncoder().encode(JSON.stringify(catalog)), 2n); await flush(512);
    const operation = await beginView(f);
    await f.send('viewVideo', 700_080_000n, 0n, 40_000n);
    f.reconfigurations[0]!.succeed(); await flush(512); await operation.selecting;
    adoptedView(f);
    expect(f.player.selection.videoAlternatives).toEqual([identity(mseMediaRefs.viewVideo), identity(low)]);
    const switching = f.player.selectVideoTrack(low).catch(() => {});
    await f.wire.accept(low, 402n);
    await f.wire.send(low, f.chunk('viewVideo', 700_100_000n, 1n), 1701n); await flush(512);
    expect(f.reconfigurations.map(call => [call.codec, call.init])).toEqual([
      [retypedView.codec, f.inits.viewVideo], ['avc1.640015', lowInit]]);
    f.reconfigurations[1]!.refuse(); await flush(512);
    expect(f.reconfigurations.slice(2).map(call => [call.codec, call.init])).toEqual([[retypedView.codec, f.inits.viewVideo]]);
    f.reconfigurations[2]!.succeed(); await flush(512); await switching;
    expect(f.installed.get('video')).toEqual(f.inits.viewVideo);
    expect(f.player.selection.video).toEqual(identity(mseMediaRefs.viewVideo));
    expect(f.errors.some(error => error.severity === 'fatal')).toBe(false);
  } finally { await f.destroy(); }
});
