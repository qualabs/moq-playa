export interface ProgramFixtureTrack {
  name: string;
  role: 'video' | 'audio';
  codec?: string;
  width?: number;
  height?: number;
  renderGroup: number;
  altGroup: number;
  sourceTrack: string;
  offsetUs: string;
  firstPresentationTimeUs: string;
  firstLocTimeUs: string;
  timescale: number;
  samples: number;
  compositionOffsetsTicks: number[];
  durationTicks: number[];
}
export interface ProgramSwitchVariant {
  kind: 'header-timing-rewrite';
  metadataOnly: false;
  mediaBytesUnchanged: false;
  encodedPayloadUnchanged: true;
  /** Whether the view and next-program video share the old video's initialization. */
  videoInit?: 'identical' | 'distinct';
  tracks: Record<'oldVideo' | 'viewVideo' | 'nextVideo' | 'oldAudio' | 'nextAudio', ProgramFixtureTrack>;
  maps: {
    program: { video: { sourceTimeUs: string; referenceTimeUs: string }; audio: { sourceTimeUs: string; referenceTimeUs: string } };
    view: { video: { sourceTimeUs: string; referenceTimeUs: string } };
  };
  fileHashes: Record<string, { source: string; beforeSha256: string; afterSha256: string }>;
  encodedPayloadProof: Record<string, { beforeSha256: string; afterSha256: string; bytes: number }>;
  timingEvidence: string;
}
export function prepareProgramSwitchVariant(source: string, destination: string,
  provenance: Readonly<Record<string, unknown>>, options?: { distinctVideo?: boolean }): Promise<Record<string, unknown> & {
    sha256: Record<string, string>; programSelectionVariant: ProgramSwitchVariant;
  }>;
