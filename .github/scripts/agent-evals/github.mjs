// A small GitHub REST client for the workflow steps (Node 20+, global fetch).
import fs from 'node:fs';

export function makeApi({ token, apiUrl = 'https://api.github.com' }) {
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'agent-evals-rotation',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  const api = async (method, path, body) => {
    const res = await fetch(`${apiUrl}${path}`, {
      method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw Object.assign(new Error(`${method} ${path.split('?')[0]}: HTTP ${res.status}`), { status: res.status });
    return res.status === 204 ? null : res.json();
  };
  // The artifact zip is a redirect to blob storage: follow it without the
  // token, which must not leave api.github.com.
  api.downloadArtifact = async (repo, id) => {
    const res = await fetch(`${apiUrl}/repos/${repo}/actions/artifacts/${id}/zip`, { headers, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      const blob = await fetch(res.headers.get('location'));
      if (!blob.ok) throw new Error(`artifact ${id}: HTTP ${blob.status}`);
      return Buffer.from(await blob.arrayBuffer());
    }
    if (!res.ok) throw new Error(`artifact ${id}: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  };
  return api;
}

// GITHUB_OUTPUT with a heredoc delimiter, safe for any value.
export function setOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  const text = String(value);
  if (!file) {
    process.stdout.write(`${name}=${text}\n`);
    return;
  }
  const delim = `EOF_${Math.random().toString(36).slice(2)}`;
  fs.appendFileSync(file, `${name}<<${delim}\n${text}\n${delim}\n`);
}

export function summary(markdown) {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  else process.stdout.write(`${markdown}\n`);
}

export const env = (name, fallback = '') => process.env[name] ?? fallback;
