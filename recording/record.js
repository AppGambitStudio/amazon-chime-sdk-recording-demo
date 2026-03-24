// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

const { spawn } = require('child_process');
const { S3Uploader } = require('./utils/upload');

const MEETING_URL = process.env.MEETING_URL;
const args = process.argv.slice(2);
const BUCKET_NAME = args[0];
const BROWSER_SCREEN_WIDTH = args[1];
const BROWSER_SCREEN_HEIGHT = args[2];

// Validate required inputs
if (!MEETING_URL) {
    console.error('[recording process] ERROR: MEETING_URL environment variable is required');
    process.exit(1);
}
if (!BUCKET_NAME) {
    console.error('[recording process] ERROR: BUCKET_NAME argument is required');
    process.exit(1);
}

console.log(`[recording process] MEETING_URL: ${MEETING_URL}`);
console.log(`[recording process] BUCKET_NAME: ${BUCKET_NAME}`);
console.log(`[recording process] BROWSER_SCREEN_WIDTH: ${BROWSER_SCREEN_WIDTH}, BROWSER_SCREEN_HEIGHT: ${BROWSER_SCREEN_HEIGHT}`);

const VIDEO_BITRATE = 3000;
const VIDEO_FRAMERATE = 30;
const VIDEO_GOP = VIDEO_FRAMERATE * 2;
const AUDIO_BITRATE = '160k';
const AUDIO_SAMPLERATE = 44100;
const AUDIO_CHANNELS = 2;
const DISPLAY = process.env.DISPLAY;

const transcodeStreamToOutput = spawn('ffmpeg', [
    '-hide_banner',
    '-loglevel', 'error',
    // disable interaction via stdin
    '-nostdin',
    // screen image size
    '-s', `${BROWSER_SCREEN_WIDTH}x${BROWSER_SCREEN_HEIGHT}`,
    // video frame rate
    '-r', `${VIDEO_FRAMERATE}`,
    // hides the mouse cursor from the resulting video
    '-draw_mouse', '0',
    // grab the x11 display as video input
    '-f', 'x11grab',
        '-i', `${DISPLAY}`,
    // grab pulse as audio input
    '-f', 'pulse',
        '-ac', '2',
        '-i', 'default',
    // codec video with libx264
    '-c:v', 'libx264',
        '-pix_fmt', 'yuv420p',
        '-profile:v', 'main',
        '-preset', 'veryfast',
        '-x264opts', 'nal-hrd=cbr:no-scenecut',
        '-minrate', `${VIDEO_BITRATE}`,
        '-maxrate', `${VIDEO_BITRATE}`,
        '-g', `${VIDEO_GOP}`,
    // apply a fixed delay to the audio stream in order to synchronize it with the video stream
    '-filter_complex', 'adelay=delays=350|350, aresample=async=1:first_pts=0',
    // codec audio with aac
    '-c:a', 'aac',
        '-b:a', `${AUDIO_BITRATE}`,
        '-ac', `${AUDIO_CHANNELS}`,
        '-ar', `${AUDIO_SAMPLERATE}`,
    // adjust fragmentation to prevent seeking(resolve issue: muxer does not support non seekable output)
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    // frag_duration needed to have it work with Safari, small value provides best quality
    '-frag_duration', '1000',
    // set output format to mp4 and output file to stdout
    '-f', 'mp4', '-'
]);

transcodeStreamToOutput.stderr.on('data', data => {
    console.log(`[transcodeStreamToOutput process] stderr: ${(new Date()).toISOString()} ffmpeg: ${data}`);
});

const MEETING_ID = process.env.MEETING_ID;
let fileName;
if (MEETING_ID) {
    fileName = `${MEETING_ID}/recording.mp4`;
} else {
    const timestamp = new Date();
    const fileTimestamp = timestamp.toISOString().substring(0, 19);
    const year = timestamp.getFullYear();
    const month = String(timestamp.getMonth() + 1).padStart(2, '0');
    const day = String(timestamp.getDate()).padStart(2, '0');
    const hour = String(timestamp.getUTCHours()).padStart(2, '0');
    fileName = `${year}/${month}/${day}/${hour}/${fileTimestamp}.mp4`;
}

const uploader = new S3Uploader(BUCKET_NAME, fileName);
const uploadPromise = uploader.uploadStream(transcodeStreamToOutput.stdout);

uploadPromise
    .then(() => {
        console.log('[recording process] upload completed successfully');
        process.exit(0);
    })
    .catch((err) => {
        console.error('[recording process] upload failed:', err);
        process.exit(1);
    });

// event handler for docker stop / ECS StopTask
process.on('SIGTERM', (code, signal) => {
    console.log(`[recording process] received SIGTERM, stopping ffmpeg...`);
    transcodeStreamToOutput.kill('SIGTERM');
    // FFmpeg SIGTERM closes its stdout, which signals end-of-stream to the Upload.
    // uploadPromise will resolve once the remaining data is flushed to S3.
});

// debug use - event handler for ctrl + c
process.on('SIGINT', (code, signal) => {
    console.log(`[recording process] received SIGINT, stopping ffmpeg...`);
    transcodeStreamToOutput.kill('SIGTERM');
});

process.on('exit', function (code) {
    console.log('[recording process] exit code', code);
});
