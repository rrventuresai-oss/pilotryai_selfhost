import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';

// Lets people look through and download the files in a business's project folder, and add files and folders to it.

const MAX_ITEMS = 500;
const MAX_TEXT_PREVIEW = 1024 * 1024;
const UPLOADS_DIR = '_attachments';
const IMAGE_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

// Names starting with a dot hold settings and keys (.env, .git), so they are never listed or sent.
const isHidden = (name) => name.startsWith('.') || name === 'node_modules';
const isInside = (parent, child) => {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

// Uploads are saved with a random prefix. People should see the name they gave the file.
function displayName(parts) {
  const name = parts.at(-1);
  if (parts[0] !== UPLOADS_DIR) return name;
  return parts.length === 1 ? 'Uploads' : name.replace(/^[0-9a-f]{12}-/, '');
}

async function resolveInside(root, relPath, privateDir) {
  const parts = String(relPath || '').split('/').filter(Boolean);
  const badName = (p) => isHidden(p) || p.includes('\0') || (process.platform === 'win32' && /[\\:]/.test(p));
  if (parts.some(badName)) throw fail(404, 'That file was not found.');
  try {
    const realRoot = await fs.promises.realpath(root);
    // Follow links first, so a link cannot lead out of the folder or to something hidden.
    const target = await fs.promises.realpath(path.join(realRoot, ...parts));
    const hidden = path.relative(realRoot, target).split(path.sep).some(isHidden);
    const isPrivate = privateDir && isInside(await fs.promises.realpath(privateDir), target);
    if (!isInside(realRoot, target) || hidden || isPrivate) throw fail(404, 'That file was not found.');
    return { parts, target, stat: await fs.promises.stat(target) };
  } catch (err) {
    if (err.status) throw err;
    if (['ENOENT', 'ENOTDIR'].includes(err.code)) {
      throw fail(404, parts.length ? 'That file was not found.' : 'The project folder was not found. Check its path in Business HQ.');
    }
    throw fail(500, 'That could not be opened.');
  }
}

async function listFolder(root, relPath, privateDir) {
  const { parts, target, stat } = await resolveInside(root, relPath, privateDir);
  if (!stat.isDirectory()) throw fail(400, 'That is not a folder.');
  const names = (await fs.promises.readdir(target)).filter((n) => !isHidden(n));
  const found = await Promise.all(
    names.map(async (name) => {
      const itemParts = [...parts, name];
      try {
        const item = await resolveInside(root, itemParts.join('/'), privateDir);
        if (!item.stat.isDirectory() && !item.stat.isFile()) return null;
        const isFolder = item.stat.isDirectory();
        return {
          name: displayName(itemParts),
          path: itemParts.join('/'),
          type: isFolder ? 'folder' : 'file',
          size: isFolder ? null : item.stat.size,
          modifiedAt: item.stat.mtime.toISOString(),
        };
      } catch {
        return null; // unreadable, removed meanwhile, or a link leading elsewhere
      }
    })
  );
  // Folders by name, then the newest files, so what was just made is easy to spot.
  const items = found.filter(Boolean).sort((a, b) => {
    if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
    return a.type === 'folder' ? a.name.localeCompare(b.name) : b.modifiedAt.localeCompare(a.modifiedAt);
  });
  return {
    path: parts.join('/'),
    trail: parts.map((_, i) => ({ name: displayName(parts.slice(0, i + 1)), path: parts.slice(0, i + 1).join('/') })),
    items: items.slice(0, MAX_ITEMS),
    total: items.length,
  };
}

async function sendFile(res, root, relPath, privateDir, preview) {
  const { parts, target, stat } = await resolveInside(root, relPath, privateDir);
  if (!stat.isFile()) throw fail(400, 'That is not a file.');
  const name = displayName(parts);
  const ext = path.extname(name).toLowerCase();
  const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };

  let type = 'application/octet-stream';
  if (preview) {
    type = IMAGE_TYPES[ext] || (ext === '.pdf' ? 'application/pdf' : null);
    // A picture file can carry scripts (SVG). This stops them if it is opened on its own.
    if (IMAGE_TYPES[ext]) headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
    if (!type) {
      // Everything else is sent as plain text, so a web page in the folder can never run as part of the app.
      if (stat.size > MAX_TEXT_PREVIEW) throw fail(413, 'This file is too big to preview. Download it to open it.');
      const buffer = await fs.promises.readFile(target);
      if (buffer.includes(0)) throw fail(415, 'This type of file has no preview. Download it to open it.');
      res.writeHead(200, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(buffer);
      return;
    }
  }

  const plainName = name.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  const fullName = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const handle = await fs.promises.open(target, 'r');
  const { size } = await handle.stat();
  res.writeHead(200, {
    ...headers,
    'Content-Type': type,
    'Content-Length': size,
    'Content-Disposition': `${preview ? 'inline' : 'attachment'}; filename="${plainName}"; filename*=UTF-8''${fullName}`,
  });
  if (size === 0) {
    await handle.close();
    res.end();
    return;
  }
  // "end" keeps the length right if the file grows while it is being sent.
  pipeline(handle.createReadStream({ end: size - 1 }), res, () => {});
}

function checkName(rawName) {
  const name = String(rawName || '').trim();
  if (!name) throw fail(400, 'A name is needed.');
  if (name.length > 100) throw fail(400, 'That name is too long. Use 100 characters or fewer.');
  // The strictest rules of Windows, Mac and Linux, so the folder works wherever it is copied to.
  if (/[\\/:*?"<>|\x00-\x1f]/.test(name) || name.endsWith('.') || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) {
    throw fail(400, 'That name can\'t be used. Leave out \\ / : * ? " < > | and don\'t end with a dot.');
  }
  if (isHidden(name)) throw fail(400, 'That name can\'t be used. Names can\'t start with a dot.');
  return name;
}

async function createFolder(root, relPath, privateDir, rawName) {
  const name = checkName(rawName);
  const { parts, target, stat } = await resolveInside(root, relPath, privateDir);
  if (!stat.isDirectory()) throw fail(400, 'That is not a folder.');
  if (parts.length === 0 && ['uploads', UPLOADS_DIR].includes(name.toLowerCase())) {
    throw fail(409, 'That name is used for files attached in chat. Pick another name.');
  }
  try {
    await fs.promises.mkdir(path.join(target, name));
  } catch (err) {
    if (err.code === 'EEXIST') throw fail(409, `There is already something called "${name}" here.`);
    throw fail(500, 'That folder could not be created.');
  }
  return { name, path: [...parts, name].join('/'), type: 'folder' };
}

// Never replaces a file: a second "plan.pdf" is saved as "plan (2).pdf".
async function saveUpload(root, relPath, privateDir, { name: rawName, buffer }) {
  const { parts, target, stat } = await resolveInside(root, relPath, privateDir);
  if (!stat.isDirectory()) throw fail(400, 'That is not a folder.');
  const wanted = checkName(rawName);
  if (parts.length === 0 && wanted.toLowerCase() === UPLOADS_DIR) throw fail(409, 'That name is already in use here.');
  const { name: base, ext } = path.parse(wanted);
  for (let n = 1; n <= 1000; n += 1) {
    const name = n === 1 ? wanted : `${base} (${n})${ext}`;
    try {
      await fs.promises.writeFile(path.join(target, name), buffer, { flag: 'wx' });
      return { name, path: [...parts, name].join('/'), type: 'file', size: buffer.length };
    } catch (err) {
      const taken = err.code === 'EEXIST' || (await fs.promises.stat(path.join(target, name)).then((st) => st.isDirectory(), () => false));
      if (!taken) throw fail(500, 'That file could not be saved.');
    }
  }
  throw fail(409, 'There are too many files with that name here.');
}

// GET /api/files          list a folder
// GET /api/files/content  download a file, or preview it with ?preview=1
// POST /api/files         make a folder, when newFolder is given
// POST /api/files/content add a file, when upload is given
export async function handleFilesRequest({ res, pathname, params, folders, privateDir = null, newFolder = null, upload = null, sendJson }) {
  try {
    const index = Number(params.get('folder')) || 0;
    const root = folders[index];
    if (!root) {
      if (pathname === '/api/files' && folders.length === 0 && !newFolder && !upload) {
        return sendJson(res, 200, { folders: [], path: '', trail: [], items: [], total: 0 });
      }
      throw fail(404, 'That folder was not found.');
    }
    const relPath = params.get('path');
    if (upload) return sendJson(res, 201, await saveUpload(root, relPath, privateDir, upload));
    if (newFolder) return sendJson(res, 201, await createFolder(root, relPath, privateDir, newFolder.name));
    if (pathname === '/api/files') {
      const names = folders.map((f) => path.basename(f) || f);
      return sendJson(res, 200, { folders: names, folder: index, ...(await listFolder(root, relPath, privateDir)) });
    }
    return await sendFile(res, root, relPath, privateDir, params.get('preview') === '1');
  } catch (err) {
    if (res.headersSent) return res.destroy();
    return sendJson(res, err.status || 500, { error: err.status ? err.message : 'That could not be opened.' });
  }
}
