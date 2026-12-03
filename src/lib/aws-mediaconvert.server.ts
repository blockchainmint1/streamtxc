// AWS MediaConvert client — minimal Worker-compatible wrapper using aws4fetch.
// We deliberately avoid the official AWS SDK; it's huge and pulls in Node-only
// transport code that breaks under Cloudflare Workers / workerd.

import { AwsClient } from "aws4fetch";

function aws() {
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
  const region = process.env.AWS_REGION;
  if (!accessKeyId || !secretAccessKey || !region) {
    throw new Error(
      "AWS not configured: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION required",
    );
  }
  return new AwsClient({ accessKeyId, secretAccessKey, region, service: "mediaconvert" });
}

export interface CreateJobOpts {
  /** S3 input URI, e.g. s3://my-input/uploads/abc.mp4 */
  inputUri: string;
  /** S3 output prefix, e.g. s3://my-output/hls/<videoId>/ — trailing slash matters */
  outputPrefix: string;
  /** Opaque ID round-tripped via userMetadata so the webhook can find the video */
  videoId: string;
}

export interface MultiInputJobOpts {
  /** Ordered list of S3 URIs (e.g. .ts segments) — MediaConvert stitches them in order. */
  inputUris: string[];
  outputPrefix: string;
  /** Opaque tag round-tripped via userMetadata. For live archives we use `live-archive:<streamId>`. */
  videoId: string;
  /** Skip this many seconds at the start of the first input (warm-up dead air). */
  trimStartSeconds?: number;
}

export function secondsToTimecode(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hh = String(Math.floor(s / 3600)).padStart(2, "0");
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${hh}:${mm}:${ss}:00`;
}

/**
 * Kick off a MediaConvert HLS job with a 3-rendition ABR ladder:
 *   720p @ 2.5 Mbps, 480p @ 1.2 Mbps, 360p @ 0.6 Mbps
 * Outputs land in `outputPrefix` as `master.m3u8` + per-rendition folders.
 * Returns the job id.
 */
export async function startHlsTranscode(opts: CreateJobOpts): Promise<{ jobId: string }> {
  const endpoint = process.env.AWS_MEDIACONVERT_ENDPOINT;
  const roleArn = process.env.AWS_MEDIACONVERT_ROLE_ARN;
  if (!endpoint || !roleArn) {
    throw new Error("AWS_MEDIACONVERT_ENDPOINT and AWS_MEDIACONVERT_ROLE_ARN required");
  }

  const body = {
    Role: roleArn,
    UserMetadata: { videoId: opts.videoId },
    Settings: {
      Inputs: [
        {
          FileInput: opts.inputUri,
          AudioSelectors: { "Audio Selector 1": { DefaultSelection: "DEFAULT" } },
          VideoSelector: {},
          TimecodeSource: "ZEROBASED",
        },
      ],
      OutputGroups: [
        {
          Name: "Apple HLS",
          OutputGroupSettings: {
            Type: "HLS_GROUP_SETTINGS",
            HlsGroupSettings: {
              Destination: opts.outputPrefix,
              SegmentLength: 6,
              MinSegmentLength: 0,
              ManifestDurationFormat: "INTEGER",
              OutputSelection: "MANIFESTS_AND_SEGMENTS",
            },
          },
          Outputs: [
            rendition("720p", 1280, 720, 2_500_000, 128_000),
            rendition("480p", 854, 480, 1_200_000, 96_000),
            rendition("360p", 640, 360, 600_000, 64_000),
          ],
        },
        audioOnlyGroup(opts.outputPrefix),
      ],
    },
  };

  const client = aws();
  const res = await client.fetch(`${endpoint.replace(/\/$/, "")}/2017-08-29/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`MediaConvert createJob failed [${res.status}]: ${text}`);
  }
  const json = (await res.json()) as { job?: { id?: string } };
  if (!json.job?.id) throw new Error("MediaConvert returned no job id");
  return { jobId: json.job.id };
}

/**
 * Kick off an HLS ABR MediaConvert job with N stitched inputs. Used to
 * reassemble a live stream's archived .ts segments into a normal HLS asset.
 */
export async function startHlsTranscodeFromInputs(
  opts: MultiInputJobOpts,
): Promise<{ jobId: string }> {
  const endpoint = process.env.AWS_MEDIACONVERT_ENDPOINT;
  const roleArn = process.env.AWS_MEDIACONVERT_ROLE_ARN;
  if (!endpoint || !roleArn) {
    throw new Error("AWS_MEDIACONVERT_ENDPOINT and AWS_MEDIACONVERT_ROLE_ARN required");
  }
  if (opts.inputUris.length === 0) {
    throw new Error("startHlsTranscodeFromInputs: no inputs");
  }
  // MediaConvert has a per-job input cap (~150). If we exceed it, fail loud
  // rather than silently drop the tail of the stream.
  if (opts.inputUris.length > 150) {
    throw new Error(
      `startHlsTranscodeFromInputs: ${opts.inputUris.length} inputs exceeds MediaConvert cap of 150`,
    );
  }

  const body = {
    Role: roleArn,
    UserMetadata: { videoId: opts.videoId },
    Settings: {
      Inputs: opts.inputUris.map((uri, i) => ({
        FileInput: uri,
        AudioSelectors: { "Audio Selector 1": { DefaultSelection: "DEFAULT" } },
        VideoSelector: {},
        TimecodeSource: "ZEROBASED",
        // Cut warm-up dead air off the front of the recording.
        ...(i === 0 && opts.trimStartSeconds && opts.trimStartSeconds > 0
          ? { InputClippings: [{ StartTimecode: secondsToTimecode(opts.trimStartSeconds) }] }
          : {}),
        // MediaLive-archived .ts segments often lack framerate metadata in
        // the container PMT, producing MediaConvert error 1040
        // ("Invalid frame rate: 0/1"). AdvancedInputFilter re-probes the
        // elementary stream and reconstructs the missing metadata before
        // handing it to the transcoder.
        FilterEnable: "AUTO",
        AdvancedInputFilter: "ENABLED",
        AdvancedInputFilterSettings: {
          Sharpening: "LOW",
        },
      })),
      OutputGroups: [
        {
          Name: "Apple HLS",
          OutputGroupSettings: {
            Type: "HLS_GROUP_SETTINGS",
            HlsGroupSettings: {
              Destination: opts.outputPrefix,
              SegmentLength: 6,
              MinSegmentLength: 0,
              ManifestDurationFormat: "INTEGER",
              OutputSelection: "MANIFESTS_AND_SEGMENTS",
            },
          },
          Outputs: [
            rendition("720p", 1280, 720, 2_500_000, 128_000),
            rendition("480p", 854, 480, 1_200_000, 96_000),
            rendition("360p", 640, 360, 600_000, 64_000),
          ],
        },
        frameCaptureGroup(opts.outputPrefix),
      ],
    },
  };

  const client = aws();
  const res = await client.fetch(`${endpoint.replace(/\/$/, "")}/2017-08-29/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`MediaConvert createJob failed [${res.status}]: ${text}`);
  }
  const json = (await res.json()) as { job?: { id?: string } };
  if (!json.job?.id) throw new Error("MediaConvert returned no job id");
  return { jobId: json.job.id };
}

/**
 * Grab a single JPEG frame from the archive so live-stream recordings get an
 * automatic poster image. Written next to the HLS output under
 * `thumbs/<id>/` (e.g. s3://bucket/thumbs/live-<streamId>/thumb.0000000.jpg).
 */
function frameCaptureGroup(hlsPrefix: string) {
  const thumbPrefix = hlsPrefix.replace(/\/hls\//, "/thumbs/");
  return {
    Name: "Frame Capture",
    OutputGroupSettings: {
      Type: "FILE_GROUP_SETTINGS",
      FileGroupSettings: { Destination: thumbPrefix },
    },
    Outputs: [
      {
        NameModifier: "thumb",
        ContainerSettings: { Container: "RAW" },
        VideoDescription: {
          Width: 1280,
          Height: 720,
          CodecSettings: {
            Codec: "FRAME_CAPTURE",
            FrameCaptureSettings: {
              // one frame every ~30s of content, keep at most 3
              FramerateNumerator: 1,
              FramerateDenominator: 30,
              MaxCaptures: 3,
              Quality: 80,
            },
          },
        },
      },
    ],
  };
}

function rendition(
  name: string,
  width: number,
  height: number,
  videoBitrate: number,
  audioBitrate: number,
) {
  return {
    NameModifier: `-${name}`,
    VideoDescription: {
      Width: width,
      Height: height,
      ScalingBehavior: "DEFAULT",
      CodecSettings: {
        Codec: "H_264",
        H264Settings: {
          RateControlMode: "QVBR",
          MaxBitrate: videoBitrate,
          QvbrSettings: { QvbrQualityLevel: 7 },
          SceneChangeDetect: "TRANSITION_DETECTION",
          GopSize: 60,
          GopSizeUnits: "FRAMES",
          CodecProfile: "MAIN",
          // Force output framerate. Some MediaLive-archived .ts segments
          // don't expose framerate metadata in a way MediaConvert can parse,
          // producing error 1040 ("Frame rate is set to follow, but there
          // is no frame rate information in the input stream info"). Our
          // MediaLive channels encode at 30 fps, so specify it explicitly.
          FramerateControl: "SPECIFIED",
          FramerateNumerator: 30,
          FramerateDenominator: 1,
        },
      },
    },
    AudioDescriptions: [
      {
        CodecSettings: {
          Codec: "AAC",
          AacSettings: {
            Bitrate: audioBitrate,
            CodingMode: "CODING_MODE_2_0",
            SampleRate: 48000,
          },
        },
      },
    ],
    ContainerSettings: { Container: "M3U8", M3u8Settings: {} },
  };
}

/**
 * Audio-only output group. Produces a single small AAC/MP4 file at
 * `<outputPrefix as audio/…>source.mp4` (e.g. audio/<cid>/source.mp4)
 * — used by the transcription pipeline to feed a compact audio blob
 * into the OpenAI-compatible /audio/transcriptions endpoint.
 */
function audioOnlyGroup(hlsPrefix: string) {
  // hlsPrefix looks like s3://bucket/hls/<id>/ — swap for audio/
  const audioPrefix = hlsPrefix.replace(/\/hls\//, "/audio/");
  return {
    Name: "Audio Only",
    OutputGroupSettings: {
      Type: "FILE_GROUP_SETTINGS",
      FileGroupSettings: { Destination: audioPrefix },
    },
    Outputs: [
      {
        NameModifier: "source",
        ContainerSettings: {
          Container: "MP4",
          Mp4Settings: { CslgAtom: "INCLUDE", FreeSpaceBox: "EXCLUDE", MoovPlacement: "PROGRESSIVE_DOWNLOAD" },
        },
        AudioDescriptions: [
          {
            CodecSettings: {
              Codec: "AAC",
              AacSettings: {
                Bitrate: 64_000,
                CodingMode: "CODING_MODE_2_0",
                SampleRate: 44_100,
              },
            },
          },
        ],
      },
    ],
  };
}

export interface CompressJobOpts {
  inputUri: string;
  /** S3 prefix, e.g. s3://bucket/compress/<id>/ — output lands as compressed.mp4 */
  outputPrefix: string;
  /** Round-tripped as userMetadata.videoId; use the `compress:` prefix so the HLS webhook ignores it. */
  videoId: string;
  width: number;
  height: number;
  maxBitrate: number;
  audioBitrate: number;
}

/**
 * One-shot "make this file smaller" job: a single H.264/AAC MP4 rendition,
 * no HLS ladder, no IPFS. The deliverable is a downloadable file.
 */
export async function startCompressTranscode(opts: CompressJobOpts): Promise<{ jobId: string }> {
  const endpoint = process.env.AWS_MEDIACONVERT_ENDPOINT;
  const roleArn = process.env.AWS_MEDIACONVERT_ROLE_ARN;
  if (!endpoint || !roleArn) {
    throw new Error("AWS_MEDIACONVERT_ENDPOINT and AWS_MEDIACONVERT_ROLE_ARN required");
  }

  const body = {
    Role: roleArn,
    UserMetadata: { videoId: opts.videoId, mode: "compress" },
    Settings: {
      Inputs: [
        {
          FileInput: opts.inputUri,
          AudioSelectors: { "Audio Selector 1": { DefaultSelection: "DEFAULT" } },
          VideoSelector: {},
          TimecodeSource: "ZEROBASED",
        },
      ],
      OutputGroups: [
        {
          Name: "Compressed",
          OutputGroupSettings: {
            Type: "FILE_GROUP_SETTINGS",
            // Destination ends in the base filename so the output is exactly <prefix>compressed.mp4
            // (MediaConvert otherwise prepends the input file name).
            FileGroupSettings: { Destination: `${opts.outputPrefix}compressed` },
          },
          Outputs: [
            {
              ContainerSettings: {
                Container: "MP4",
                Mp4Settings: {
                  CslgAtom: "INCLUDE",
                  FreeSpaceBox: "EXCLUDE",
                  MoovPlacement: "PROGRESSIVE_DOWNLOAD",
                },
              },
              VideoDescription: {
                Width: opts.width,
                Height: opts.height,
                // Fit inside the box, keep the source aspect ratio (letterbox
                // rather than stretch), and never change the source frame rate.
                ScalingBehavior: "DEFAULT",
                CodecSettings: {
                  Codec: "H_264",
                  H264Settings: {
                    RateControlMode: "QVBR",
                    MaxBitrate: opts.maxBitrate,
                    QvbrSettings: { QvbrQualityLevel: 7 },
                    SceneChangeDetect: "TRANSITION_DETECTION",
                    GopSize: 60,
                    GopSizeUnits: "FRAMES",
                    CodecProfile: "MAIN",
                    FramerateControl: "INITIALIZE_FROM_SOURCE",
                  },
                },
              },
              AudioDescriptions: [
                {
                  CodecSettings: {
                    Codec: "AAC",
                    AacSettings: {
                      Bitrate: opts.audioBitrate,
                      CodingMode: "CODING_MODE_2_0",
                      SampleRate: 48000,
                    },
                  },
                },
              ],
            },
          ],
        },
      ],
    },
  };

  const client = aws();
  const res = await client.fetch(`${endpoint.replace(/\/$/, "")}/2017-08-29/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`MediaConvert compress job failed [${res.status}]: ${text}`);
  }
  const json = (await res.json()) as { job?: { id?: string } };
  if (!json.job?.id) throw new Error("MediaConvert returned no job id");
  return { jobId: json.job.id };
}

export interface JobDescription {
  job?: {
    id?: string;
    status?: string;
    jobPercentComplete?: number;
    errorCode?: number;
    errorMessage?: string;
    createdAt?: string;
    timing?: { submitTime?: string; startTime?: string; finishTime?: string };
  };
}

/**
 * Kick a MediaConvert job that only produces the small AAC/MP4 audio-only
 * output used for transcription. Used to backfill captions on videos that
 * were transcoded before the audio-only group was added to the ladder.
 *
 * userMetadata.mode = "audio-only" so the mediaconvert webhook knows to
 * short-circuit the HLS pin path and just run transcription.
 */
export async function startAudioOnlyTranscode(opts: CreateJobOpts): Promise<{ jobId: string }> {
  const endpoint = process.env.AWS_MEDIACONVERT_ENDPOINT;
  const roleArn = process.env.AWS_MEDIACONVERT_ROLE_ARN;
  if (!endpoint || !roleArn) {
    throw new Error("AWS_MEDIACONVERT_ENDPOINT and AWS_MEDIACONVERT_ROLE_ARN required");
  }
  const body = {
    Role: roleArn,
    UserMetadata: { videoId: opts.videoId, mode: "audio-only" },
    Settings: {
      Inputs: [
        {
          FileInput: opts.inputUri,
          AudioSelectors: { "Audio Selector 1": { DefaultSelection: "DEFAULT" } },
          VideoSelector: {},
          TimecodeSource: "ZEROBASED",
        },
      ],
      OutputGroups: [audioOnlyGroup(opts.outputPrefix)],
    },
  };
  const client = aws();
  const res = await client.fetch(`${endpoint.replace(/\/$/, "")}/2017-08-29/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`MediaConvert createJob (audio-only) failed [${res.status}]: ${text}`);
  }
  const json = (await res.json()) as { job?: { id?: string } };
  if (!json.job?.id) throw new Error("MediaConvert returned no job id");
  return { jobId: json.job.id };
}

/** Fetch the status/details of a MediaConvert job by id. */
export async function describeJob(jobId: string): Promise<JobDescription> {
  const endpoint = process.env.AWS_MEDIACONVERT_ENDPOINT;
  if (!endpoint) throw new Error("AWS_MEDIACONVERT_ENDPOINT required");
  const client = aws();
  const res = await client.fetch(
    `${endpoint.replace(/\/$/, "")}/2017-08-29/jobs/${encodeURIComponent(jobId)}`,
    { method: "GET" },
  );
  const text = await res.text();
  if (!res.ok) throw new Error(`MediaConvert describeJob failed [${res.status}]: ${text}`);
  return JSON.parse(text) as JobDescription;
}