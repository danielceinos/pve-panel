// Files dropped on a server's page. What happens with them: ../uploads.js

import {
  BLOCK_SIZE, MAX_FILES, uploadInfo, startUpload, openUpload, takeBlock, finishFile, endUpload,
} from '../uploads.js';
import { ownedGuest } from './vms.js';

const FILE = {
  type: 'object',
  properties: { n: { type: 'integer', minimum: 0, maximum: MAX_FILES - 1 } },
};

export default async function uploadRoutes(app) {
  // Before the body is read: only signed-in customers may send blocks
  app.addHook('onRequest', app.authenticate);
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (req, body, done) => done(null, body));

  app.get('/api/vms/:vmid/uploads', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (req) => uploadInfo(await ownedGuest(req)));

  app.post('/api/vms/:vmid/uploads', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: {
      body: {
        type: 'object',
        required: ['folder', 'files'],
        additionalProperties: false,
        properties: {
          folder: { type: 'string', maxLength: 4096 },
          files: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_FILES,
            items: {
              type: 'object',
              required: ['name', 'size'],
              additionalProperties: false,
              properties: {
                name: { type: 'string', minLength: 1, maxLength: 255 },
                size: { type: 'integer', minimum: 0 },
              },
            },
          },
        },
      },
    },
  }, async (req, reply) => reply.code(201).send(await startUpload(await ownedGuest(req), req.body)));

  // One block of a file
  app.put('/api/vms/:vmid/uploads/:id/:n', {
    bodyLimit: BLOCK_SIZE,
    logLevel: 'warn', // a large file is thousands of these
    schema: {
      params: FILE,
      querystring: { type: 'object', required: ['offset'], properties: { offset: { type: 'integer', minimum: 0 } } },
    },
  }, async (req, reply) => {
    const upload = openUpload(req.params.id, await ownedGuest(req));
    if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ error: 'Send the block as application/octet-stream' });
    await takeBlock(upload, req.params.n, req.query.offset, req.body);
    return reply.code(204).send();
  });

  // All blocks of a file were sent
  app.post('/api/vms/:vmid/uploads/:id/:n', {
    schema: {
      params: FILE,
      body: { type: 'object', additionalProperties: false, properties: { replace: { type: 'boolean' } } },
    },
  }, async (req, reply) => {
    await finishFile(req, openUpload(req.params.id, await ownedGuest(req)), req.params.n, req.body.replace);
    return reply.code(204).send();
  });

  app.delete('/api/vms/:vmid/uploads/:id', async (req, reply) => {
    endUpload(openUpload(req.params.id, await ownedGuest(req))); // cleans up in the background
    return reply.code(204).send();
  });
}
