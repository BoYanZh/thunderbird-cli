import { request } from 'node:https';
import { credentials, MAX_FRAME, MAX_REQUEST, fault } from '../host/common.mjs';
export async function call(home, operation, params = {}) {
  const tls = await credentials(home, 'client');
  const body = Buffer.from(JSON.stringify({ operation, params }));
  if (body.length > MAX_REQUEST) throw fault('TOO_LARGE');
  // Native HTTPS verifies the private CA, IP SAN and server EKU; no redirect handling or retry.
  return new Promise((resolve, reject) => {
    const req = request({ ...tls, host: '127.0.0.1', path: '/rpc', method: 'POST', agent: false,
      rejectUnauthorized: true, headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } }, res => {
      const chunks = []; let size = 0;
      res.on('data', chunk => { size += chunk.length; if (size > MAX_FRAME) res.destroy(fault('TOO_LARGE')); else chunks.push(chunk); });
      res.on('error', reject);
      res.on('end', () => {
        try {
          if (res.statusCode >= 300 && res.statusCode < 400) throw fault('REDIRECT_REFUSED');
          const value = JSON.parse(Buffer.concat(chunks));
          if (!value || typeof value.ok !== 'boolean' || (res.statusCode !== 200 && value.ok)) throw fault('INVALID_RESPONSE');
          resolve(value);
        } catch (error) { reject(fault(error.code === 'REDIRECT_REFUSED' ? error.code : 'INVALID_RESPONSE')); }
      });
    });
    const timer = setTimeout(() => req.destroy(fault('OUTCOME_UNKNOWN')), 20000);
    req.once('close', () => clearTimeout(timer));
    req.on('error', error => reject(fault(error.code === 'OUTCOME_UNKNOWN' ? error.code : 'CONNECTION_FAILED',
      'Connection failed or timed out; for write requests query status before retrying')));
    req.end(body);
  });
}
