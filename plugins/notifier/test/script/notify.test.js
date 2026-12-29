// backend/notify.sh against a fake server on this machine: the request it sends, what it prints for each way a send
// can end, and that no secret shows in a process list or stays in a file. The script's own wget is the one of the
// machine (a link in a fake Entware root); the script that is tested is the one named by NOTIFY_SCRIPT, or the
// plugin's own.
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import {fileURLToPath} from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = process.env.NOTIFY_SCRIPT ?? path.resolve(HERE, '../../backend/notify.sh');

const SECRET_URL_PATH = '/secret-path-4f1c';
const SECRET_HEADER = 'secret-header-value-77aa';
const SECRET_TEXT = 'secret message text 99ee';

/** The permission bits of a file, as the octal digits `ls -l` shows. */
const permissions = (file) => (statSync(file).mode % 0o1000);

let work;
let root;
let tmp;
let httpServer;
let otherServer;
let httpsServer;
let wrongServer;
let proxyServer;
let seen;
let hold = 0;
let answer = {status: 200, body: '{"ok":true}'};

const certificate = (name, host) => {
  const key = path.join(work, `${name}.key`);
  const cert = path.join(work, `${name}.crt`);
  const made = spawnSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    key,
    '-out',
    cert,
    '-days',
    '2',
    '-subj',
    `/CN=${host}`,
    '-addext',
    `subjectAltName=DNS:${host},IP:127.0.0.1`,
  ]);

  assert.equal(made.status, 0, made.stderr?.toString());

  return {key: readFileSync(key), cert: readFileSync(cert)};
};

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

const handler = (request, response) => {
  const chunks = [];

  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    seen.push({
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    });

    setTimeout(() => {
      response.writeHead(answer.status, {
        'content-type': 'application/json',
        ...(answer.location === undefined ? {} : {location: answer.location}),
      });
      response.end(answer.body);
    }, hold);
  });
};

before(async () => {
  work = mkdtempSync(path.join(tmpdir(), 'notify-script-'));
  root = path.join(work, 'opt');
  tmp = path.join(work, 'tmp');
  mkdirSync(path.join(root, 'libexec'), {recursive: true});
  mkdirSync(path.join(root, 'etc/ssl/certs'), {recursive: true});
  mkdirSync(tmp);

  const wget = spawnSync('sh', ['-c', 'command -v wget']).stdout.toString().trim();

  assert.ok(wget, 'this machine has no wget');
  symlinkSync(wget, path.join(root, 'libexec/wget-ssl'));

  const good = certificate('good', 'localhost');
  const wrong = certificate('wrong', 'other.example');

  writeFileSync(path.join(root, 'etc/ssl/certs/ca-certificates.crt'), good.cert);

  httpServer = http.createServer(handler);
  otherServer = http.createServer((request, response) => {
    seen.push({other: request.url, headers: request.headers});
    response.end('{}');
  });
  httpsServer = https.createServer(good, handler);
  wrongServer = https.createServer(wrong, handler);
  proxyServer = http.createServer((request, response) => {
    seen.push({proxied: request.url, authorization: request.headers['proxy-authorization']});
    response.end('via-proxy');
  });
  proxyServer.on('connect', (request, socket) => {
    seen.push({connect: request.url});

    const [host, port] = request.url.split(':');
    const upstream = net.connect(Number(port), host === 'localhost' ? '127.0.0.1' : host, () => {
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
      upstream.pipe(socket);
      socket.pipe(upstream);
    });

    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
});

const ports = {};

before(async () => {
  ports.http = await listen(httpServer);
  ports.other = await listen(otherServer);
  ports.https = await listen(httpsServer);
  ports.wrong = await listen(wrongServer);
  ports.proxy = await listen(proxyServer);
});

after(() => {
  for (const server of [httpServer, otherServer, httpsServer, wrongServer, proxyServer]) {
    server.closeAllConnections?.();
    server.close();
  }

  rmSync(work, {recursive: true, force: true});
});

const reset = () => {
  seen = [];
  hold = 0;
  answer = {status: 200, body: '{"ok":true}'};
};

const environment = (extra) => ({
  PATH: process.env.PATH,
  NOTIFY_ROOT: root,
  NOTIFY_TMP: tmp,
  NOTIFY_TYPE: 'application/json',
  NOTIFY_BODY: '{"text":"hello"}',
  NOTIFY_RC: '',
  ...extra,
});

/** Runs the script to its end. The fake servers live in this process, so the run cannot block it. */
const run = (extra, args = []) =>
  new Promise((resolve) => {
    const child = spawn(SCRIPT, args, {env: environment(extra), stdio: ['ignore', 'pipe', 'pipe']});
    const out = {stdout: '', stderr: ''};
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);

    child.stdout.on('data', (chunk) => (out.stdout += chunk));
    child.stderr.on('data', (chunk) => (out.stderr += chunk));
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({code, signal, ...out});
    });
  });

/** Everything every process had on its command line for as long as `until` takes, as one text. */
const watchProcesses = async (until) => {
  let text = '';
  let done = false;

  until.finally(() => {
    done = true;
  });

  while (!done) {
    for (const entry of readdirSync('/proc')) {
      if (/^\d+$/.test(entry)) {
        try {
          text += `${readFileSync(`/proc/${entry}/cmdline`, 'latin1').replaceAll('\0', ' ')}\n`;
        } catch {
          // The process ended.
        }
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  return text;
};

/** Starts the script and gives its process group, so a stop reaches wget too. */
const start = (extra) => {
  const child = spawn(SCRIPT, [], {env: environment(extra), detached: true, stdio: ['ignore', 'pipe', 'pipe']});
  const ended = new Promise((resolve) => child.once('exit', (code, signal) => resolve({code, signal})));

  return {child, ended};
};

/** Polls until the condition holds; it gives up after ten seconds, so a call that ended early fails the test. */
const eventually = async (what, condition) => {
  const deadline = Date.now() + 10_000;

  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`${what}: not seen within 10 s`);
    }

    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const leftovers = () => readdirSync(tmp);

const postTo = (port, route = '/hook', scheme = 'http') =>
  `${scheme}://${scheme === 'https' ? 'localhost' : '127.0.0.1'}:${port}${route}`;

describe('what is sent', () => {
  test('a POST with the body and the content type, the headers from the settings, and the answer printed', async () => {
    reset();

    const result = await run({
      NOTIFY_URL: postTo(ports.https, SECRET_URL_PATH, 'https'),
      NOTIFY_BODY: '{"text":"ünï é я"}',
      NOTIFY_RC: `header = X-Key: ${SECRET_HEADER}`,
    });

    assert.deepEqual(
      {code: result.code, stdout: result.stdout, stderr: result.stderr},
      {code: 0, stdout: '{"ok":true}', stderr: 'http 200\n'},
    );
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[0].url, SECRET_URL_PATH);
    assert.equal(seen[0].headers['content-type'], 'application/json');
    assert.equal(seen[0].headers['x-key'], SECRET_HEADER);
    assert.equal(seen[0].body, '{"text":"ünï é я"}');
  });

  test('a body with quotes, dollar signs, back quotes and line breaks arrives as it is', async () => {
    reset();

    const body = '{"text":"a \\"quote\\" $HOME `id` $(id) %s \\\\n"}\n{"second":"line"}';
    const result = await run({NOTIFY_URL: postTo(ports.http), NOTIFY_BODY: body});

    assert.equal(result.code, 0);
    assert.equal(seen[0].body, body);
  });

  test('the proxy of the settings is used for http and for https, and a user name in it is passed on', async () => {
    reset();

    const rc =
      `use_proxy = on\nhttp_proxy = http://user:pw@127.0.0.1:${ports.proxy}/\nhttps_proxy = http://127.0.0.1:${ports.proxy}/`;

    assert.equal((await run({NOTIFY_URL: 'http://example.invalid/x', NOTIFY_RC: rc})).stdout, 'via-proxy');
    assert.equal((await run({NOTIFY_URL: postTo(ports.https, '/x', 'https'), NOTIFY_RC: rc})).code, 0);
    assert.equal(seen[0].proxied, 'http://example.invalid/x');
    assert.equal(seen[0].authorization, `Basic ${Buffer.from('user:pw').toString('base64')}`);
    assert.deepEqual(seen[1], {connect: `localhost:${ports.https}`});
  });

  test('a proxy that is not HTTP makes wget fail without a status, which the plugin treats as its own failure', async () => {
    reset();

    const result = await run({
      NOTIFY_URL: postTo(ports.http),
      NOTIFY_RC: 'use_proxy = on\nhttp_proxy = socks5://127.0.0.1:1080/',
    });

    assert.equal(result.code, 8);
    assert.ok(!/^http /m.test(result.stderr), result.stderr);
  });
});

describe('how a send ends', () => {
  test('an error from the server: exit 8, its status, and its body for the plugin to read', async () => {
    reset();
    answer = {status: 429, body: '{"ok":false,"parameters":{"retry_after":5}}'};

    const result = await run({NOTIFY_URL: postTo(ports.http)});

    assert.deepEqual(
      {code: result.code, stdout: result.stdout, stderr: result.stderr},
      {code: 8, stdout: answer.body, stderr: 'http 429\n'},
    );
  });

  test('the status printed on stderr is the server\'s answer: a 404, with nothing else on the stream', async () => {
    reset();
    answer = {status: 404, body: '{}'};

    assert.equal((await run({NOTIFY_URL: postTo(ports.http)})).stderr, 'http 404\n');
  });

  test('no connection: exit 4 and no status', async () => {
    reset();

    // A port that was free a moment ago.
    const closed = net.createServer();

    await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));

    const port = closed.address().port;

    await new Promise((resolve) => closed.close(resolve));

    const result = await run({NOTIFY_URL: `http://127.0.0.1:${port}/x`});

    assert.deepEqual({code: result.code, stdout: result.stdout, stderr: result.stderr}, {code: 4, stdout: '',
      stderr: ''});
  });

  test('a certificate the device does not trust: exit 5', async () => {
    reset();

    const result = await run({NOTIFY_URL: postTo(ports.wrong, '/x', 'https')});

    assert.deepEqual({code: result.code, stdout: result.stdout, stderr: result.stderr}, {code: 5, stdout: '',
      stderr: ''});
    assert.equal(seen.length, 0);
  });

  test('no wget, or a wget that is not GNU Wget: exit 91 before anything is sent', async () => {
    reset();
    assert.equal((await run({NOTIFY_URL: postTo(ports.http), NOTIFY_ROOT: path.join(work, 'empty')})).code, 91);

    const plain = path.join(work, 'plain-root');

    mkdirSync(path.join(plain, 'bin'), {recursive: true});
    writeFileSync(path.join(plain, 'bin/wget'), '#!/bin/sh\necho "BusyBox v1 multi-call binary"\nexit 1\n');
    chmodSync(path.join(plain, 'bin/wget'), 0o755);
    assert.equal((await run({NOTIFY_URL: postTo(ports.http), NOTIFY_ROOT: plain})).code, 91);
    assert.equal(seen.length, 0);
  });

  test('a redirect is not followed: the other address gets neither the header nor the body', async () => {
    reset();

    for (const status of [302, 307]) {
      answer = {status, body: '', location: `http://127.0.0.1:${ports.other}/elsewhere`};

      const result = await run({
        NOTIFY_URL: postTo(ports.http),
        NOTIFY_RC: `header = X-Key: ${SECRET_HEADER}`,
      });

      assert.deepEqual({code: result.code, stderr: result.stderr}, {code: 8, stderr: `http ${status}\n`});
    }

    assert.equal(seen.filter((request) => request.other !== undefined).length, 0);
  });

  test('wget is told to give up after 15 s, to try once and not to follow a redirect', async () => {
    const fake = path.join(work, 'fake-root');
    const record = path.join(work, 'wget-arguments');

    mkdirSync(path.join(fake, 'libexec'), {recursive: true});
    writeFileSync(
      path.join(fake, 'libexec/wget-ssl'),
      `#!/bin/sh\ncase $1 in --version) echo "GNU Wget 1.21";; *) printf '%s\\n' "$@" >${record};; esac\n`,
    );
    chmodSync(path.join(fake, 'libexec/wget-ssl'), 0o755);

    assert.equal((await run({NOTIFY_URL: postTo(ports.http), NOTIFY_ROOT: fake})).code, 0);

    const given = readFileSync(record, 'utf8').split('\n');

    for (const argument of ['--timeout=15', '--tries=1', '--max-redirect=0']) {
      assert.ok(given.includes(argument), `${argument} is missing`);
    }
  });

  test('the facts: seconds since the start, the id of the boot, the name of the device and which wget there is', async () => {
    const facts = await run({}, ['facts']);

    assert.equal(facts.code, 0);
    assert.match(facts.stdout, /^uptime=\d+(\.\d+)?\nboot=[0-9a-f-]+\nhostname=\S+\nwget=wget-ssl\n$/);
    assert.match((await run({NOTIFY_ROOT: path.join(work, 'empty')}, ['facts'])).stdout, /\nwget=none\n$/);
  });
});

describe('what is kept private', () => {
  test('no secret is in a process list while the send runs', async () => {
    reset();
    hold = 600;

    const running = start({
      NOTIFY_URL: postTo(ports.https, SECRET_URL_PATH, 'https'),
      NOTIFY_BODY: JSON.stringify({text: SECRET_TEXT}),
      NOTIFY_RC: `header = X-Key: ${SECRET_HEADER}\nuse_proxy = off`,
    });
    const listing = await watchProcesses(running.ended);

    assert.match(listing, /--post-file=/, 'the watch missed wget');

    for (const secret of [SECRET_URL_PATH, SECRET_HEADER, SECRET_TEXT, 'X-Key']) {
      assert.ok(!listing.includes(secret), `a process had ${secret} on its command line`);
    }
  });

  test('what wget reads is in a folder and files only the user can open', async () => {
    reset();
    hold = 400;

    const running = start({NOTIFY_URL: postTo(ports.http), NOTIFY_RC: `header = X-Key: ${SECRET_HEADER}`});
    let found = null;

    await eventually('a folder of the call', () => {
      const [name] = leftovers();

      if (name !== undefined) {
        const dir = path.join(tmp, name);

        found = {
          dir: permissions(dir),
          files: readdirSync(dir).map((file) => permissions(path.join(dir, file))),
        };
      }

      return found !== null;
    });

    await running.ended;
    assert.equal(found.dir, 0o700);
    assert.ok(found.files.length > 0 && found.files.every((mode) => mode === 0o600), JSON.stringify(found));
  });

  test('nothing is left after a send that worked, a send that the server refused, and a send that found no network', async () => {
    reset();
    await run({NOTIFY_URL: postTo(ports.http)});
    assert.deepEqual(leftovers(), []);

    answer = {status: 500, body: '{}'};
    await run({NOTIFY_URL: postTo(ports.http)});
    assert.deepEqual(leftovers(), []);

    await run({NOTIFY_URL: 'http://127.0.0.1:1/x'});
    assert.deepEqual(leftovers(), []);
  });

  test('nothing is left after a call that the host stopped', async () => {
    reset();
    hold = 5000;

    const running = start({NOTIFY_URL: postTo(ports.http)});

    await eventually('a folder of the call', () => leftovers().length > 0);

    // The host stops a call with TERM to its whole group.
    process.kill(-running.child.pid, 'SIGTERM');

    const ended = await running.ended;

    assert.notEqual(ended.code, 0);
    assert.deepEqual(leftovers(), []);
  });

  test('a folder that a killed call left behind is removed by the next send', async () => {
    reset();
    hold = 5000;

    const running = start({NOTIFY_URL: postTo(ports.http)});

    await eventually('a folder of the call', () => leftovers().length > 0);

    process.kill(-running.child.pid, 'SIGKILL');
    await running.ended;
    assert.equal(leftovers().length, 1, 'a killed call cannot clean up');

    hold = 0;
    assert.equal((await run({NOTIFY_URL: postTo(ports.http)})).code, 0);
    assert.deepEqual(leftovers(), []);
  });

  test('the output of a failed send holds no address, header or text', async () => {
    reset();
    answer = {status: 500, body: '{}'};

    const result = await run({
      NOTIFY_URL: postTo(ports.http, SECRET_URL_PATH),
      NOTIFY_BODY: JSON.stringify({text: SECRET_TEXT}),
      NOTIFY_RC: `header = X-Key: ${SECRET_HEADER}`,
    });

    assert.equal(result.stderr, 'http 500\n');

    for (const secret of [SECRET_URL_PATH, SECRET_HEADER, SECRET_TEXT]) {
      assert.ok(!(result.stdout + result.stderr).includes(secret));
    }
  });
});
