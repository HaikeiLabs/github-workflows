// Shared fixtures for the agent-evals script tests.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

export function tempRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-evals-'));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

// An agent suite file (agentware.eval-suite.v1 shape: cases[].id).
export const agentSuite = (...ids) => ({ schema: 'agentware.eval-suite.v1', cases: ids.map((id) => ({ id })) });
// A skill's evals/evals.json (evals[].id, integers).
export const skillEvals = (...ids) => ({ evals: ids.map((id) => ({ id, prompt: `case ${id}` })) });

// A minimal zip writer (stored or deflated entries), enough to test the reader.
export function makeZip(entries, { deflate = true } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const raw = Buffer.from(text);
    const data = deflate ? zlib.deflateRawSync(raw) : raw;
    const nameBuf = Buffer.from(name);
    const crc = zlib.crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

// A fake GitHub REST client: routes maps "METHOD path" (query included) to a
// response or a function; every call is recorded.
export function fakeApi(routes) {
  const calls = [];
  const api = async (method, url, body) => {
    calls.push({ method, url, body });
    const key = `${method} ${url}`;
    if (!(key in routes)) throw Object.assign(new Error(`unexpected ${key}`), { status: 404 });
    const r = routes[key];
    return typeof r === 'function' ? r(body) : r;
  };
  api.calls = calls;
  return api;
}

export const HOUR = 3600 * 1000;
export const at = (iso) => new Date(iso).getTime();
