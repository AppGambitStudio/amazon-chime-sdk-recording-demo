// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

const { S3Client } = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');

/**
 * S3Upload Class
 * Upload a recording artifact to S3
 */
class S3Uploader {
    /**
     * @constructor
     * @param {string} bucket - the S3 bucket name uploaded to
     * @param {string} key - the file name in S3 bucket
     */
    constructor(bucket, key) {
        this.bucket = bucket;
        this.key = key;
        this.s3Client = new S3Client();
        console.log(`[upload process] constructed S3 client for bucket: ${this.bucket}, key: ${this.key}`);
    }

    /**
     * Upload a stream to S3 using multipart upload.
     * @param {ReadableStream} stream - the stream to upload
     * @returns {Promise} resolves when upload completes
     */
    async uploadStream(stream) {
        const upload = new Upload({
            client: this.s3Client,
            params: {
                Bucket: this.bucket,
                Key: this.key,
                Body: stream,
                ContentType: 'video/mp4'
            }
        });

        upload.on('httpUploadProgress', (progress) => {
            console.log(`[stream upload process]: on httpUploadProgress ${progress.loaded} bytes`);
        });

        try {
            const result = await upload.done();
            console.log(`[stream upload process] - success - uploaded to: ${this.bucket}/${this.key}`);
            return result;
        } catch (err) {
            console.error('[stream upload process] - failure:', err);
            throw err;
        }
    }
}

module.exports = {
    S3Uploader
};
