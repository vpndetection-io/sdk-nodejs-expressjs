// The adapter, against a real Express app on a real socket. The shared
// conformance corpus is asserted in conformance.test.mjs.
//
// A test server answers on the loopback, so `req.ip` is a bogon and is answered
// locally without a request. Anything that needs a served answer therefore has
// to arrive wearing a public address - through `trust proxy`, or a selector.

import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';
import { after, test } from 'node:test';

import express from 'express';
import { VPNDetection } from 'vpndetection';

import {
    defaultIpSelector, headerIpSelector, vpndetection, xffIpSelector,
} from '../dist/index.js';

const PUBLIC_IP = '45.83.91.1';
// The client names itself and its version on every request, from 5.19.0.
const BASE_VERSION = createRequire(import.meta.url)('vpndetection/package.json').version;
const servers = [];

after(() => {
    for (const s of servers) {
        s.close();
    }
});

// A client whose every answer is `body`, recording the addresses it was asked
// about - which is what the client-address tests actually assert on.
function stubClient(body = { is_vpn: true, vpn: { provider: 'nordvpn' } }) {
    const asked = [];
    const client = new VPNDetection({
        cache: false,
        retries: 0,
        fetch: async (input) => {
            const url = new URL(typeof input === 'string' ? input : input.url);
            const ip = decodeURIComponent(url.pathname.slice(1));
            asked.push(ip);
            return new Response(JSON.stringify({ ip: ip, ...body }), {
                status: 200, headers: { 'content-type': 'application/json' },
            });
        },
    });
    return { client: client, asked: asked };
}

async function serve(configure) {
    const app = express();
    configure(app);
    app.get('/', (req, res) => {
        res.json({
            ip: req.vpndetection?.ip ?? null,
            isVpn: req.vpndetection?.result?.isVpn ?? null,
            isBogon: req.vpndetection?.result?.isBogon ?? null,
            error: req.vpndetection?.error?.kind ?? null,
            attached: req.vpndetection !== undefined,
        });
    });
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    servers.push(server);
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (headers = {}) => {
        const res = await fetch(`${base}/`, { headers: headers });
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    call.port = server.address().port;
    return call;
}

// A request written to the socket by hand, so a header line can repeat: `fetch` folds a repeated header into
// one before it is sent. `lines` are the header lines as sent, in order; the answer is the JSON body.
async function rawGet(port, lines) {
    const socket = net.connect(port, '127.0.0.1');
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    await new Promise((resolve, reject) => {
        socket.on('connect', resolve);
        socket.on('error', reject);
    });
    socket.write(['GET / HTTP/1.1', 'Host: 127.0.0.1', ...lines, 'Connection: close', '', ''].join('\r\n'));
    await new Promise((resolve) => socket.on('close', resolve));
    const text = Buffer.concat(chunks).toString('utf8');
    return { status: Number(/^HTTP\/1\.1 (\d+)/.exec(text)[1]), body: JSON.parse(text.slice(text.indexOf('\r\n\r\n') + 4)) };
}

// Most cases only care about the decision, not about where the address came
// from, so they pin the address and let the selectors be tested on their own.
const fixedIp = () => PUBLIC_IP;

test('enriches the request and leaves the decision to the app', async () => {
    const { client: client, asked: asked } = stubClient();
    const call = await serve((app) => app.use(vpndetection({
        client: client, ipSelector: fixedIp,
    })));
    const res = await call();
    assert.equal(res.status, 200);
    assert.equal(res.body.attached, true);
    assert.equal(res.body.isVpn, true);
    assert.equal(res.body.ip, PUBLIC_IP);
    assert.deepEqual(asked, [PUBLIC_IP]);
});

test('blocks with 403 when the condition matches, and passes when it does not', async () => {
    const vpn = stubClient({ is_vpn: true, vpn: { provider: 'nordvpn' } });
    const blocked = await serve((app) => app.use(vpndetection({
        client: vpn.client, ipSelector: fixedIp, blockCondition: { isVpn: true },
    })));
    const denied = await blocked();
    assert.equal(denied.status, 403);
    assert.deepEqual(denied.body, { error: 'access denied' });

    const clean = stubClient({ is_vpn: false, vpn: {} });
    const allowed = await serve((app) => app.use(vpndetection({
        client: clean.client, ipSelector: fixedIp, blockCondition: { isVpn: true },
    })));
    assert.equal((await allowed()).status, 200);
});

// Every answer carries is_bot, and a paid one's bot says whether its operator
// vouches for the address, so either condition blocks a bot's public address and
// lets the rest through.
test('a condition on a bot blocks a bot and passes the rest', async () => {
    for (const condition of [{ isBot: true }, { bot: { verified: true } }]) {
        for (const [isBot, bot] of [[true, { provider: 'google', verified: true }], [false, {}]]) {
            const served = stubClient({ is_vpn: false, is_bot: isBot, bot: bot });
            const call = await serve((app) => app.use(vpndetection({
                client: served.client, ipSelector: fixedIp, blockCondition: condition,
            })));
            assert.equal((await call()).status, isBot ? 403 : 200, `${JSON.stringify(condition)} against isBot ${isBot}`);
            assert.deepEqual(served.asked, [PUBLIC_IP]);
        }
    }
});

test('a condition reaching the evidence fields is what a flag list cannot do', async () => {
    const nord = stubClient({ is_vpn: true, vpn: { provider: 'nordvpn' } });
    const call = await serve((app) => app.use(vpndetection({
        client: nord.client, ipSelector: fixedIp, blockCondition: { vpn: { provider: 'mullvad' } },
    })));
    assert.equal((await call()).status, 200, 'a different provider must not match');

    const mullvad = stubClient({ is_vpn: true, vpn: { provider: 'mullvad' } });
    const call2 = await serve((app) => app.use(vpndetection({
        client: mullvad.client, ipSelector: fixedIp,
        blockCondition: { vpn: { provider: 'mullvad' } },
    })));
    assert.equal((await call2()).status, 403);
});

test('onBlocked replaces the refusal entirely', async () => {
    const { client: client } = stubClient();
    const call = await serve((app) => app.use(vpndetection({
        client: client,
        ipSelector: fixedIp,
        blockCondition: { isVpn: true },
        onBlocked: (req, res, lookup) => {
            res.status(451).json({ why: lookup.result.vpn.provider });
        },
    })));
    const res = await call();
    assert.equal(res.status, 451);
    assert.deepEqual(res.body, { why: 'nordvpn' });
});

test('skip leaves the request untouched', async () => {
    const { client: client, asked: asked } = stubClient();
    const call = await serve((app) => app.use(vpndetection({
        client: client, ipSelector: fixedIp, blockCondition: { isVpn: true },
        skip: (req) => req.headers['x-skip'] === '1',
    })));
    const res = await call({ 'x-skip': '1' });
    assert.equal(res.status, 200);
    assert.equal(res.body.attached, false);
    assert.deepEqual(asked, []);
    // The request skip does not claim is looked up and refused, or the above passes with no middleware.
    assert.equal((await call()).status, 403);
    assert.deepEqual(asked, [PUBLIC_IP]);
});

test('a failing lookup lets the visitor through', async () => {
    const failing = new VPNDetection({
        retries: 0,
        fetch: async () => new Response('{"error":"boom"}', { status: 500 }),
    });
    const call = await serve((app) => app.use(vpndetection({
        client: failing, ipSelector: fixedIp, blockCondition: { isVpn: true },
    })));
    const res = await call();
    assert.equal(res.status, 200);
    assert.equal(res.body.error, 'server_error');
});

test('onMissingField: throw reaches the express error handler', async () => {
    const free = stubClient({ is_vpn: true });
    const call = await serve((app) => {
        app.use(vpndetection({
            client: free.client, ipSelector: fixedIp,
            blockCondition: { isHosting: true }, onMissingField: 'throw',
        }));
        app.use((err, _req, res, _next) => {
            res.status(500).json({ message: err.message });
        });
    });
    const res = await call();
    assert.equal(res.status, 500);
    assert.match(res.body.message, /does not include/);
});

// An answer without is_vpn reads it absent. The middleware attaches it, and a condition on it never matches:
// it is a plan gap, reported under onMissingField and a 500 under 'throw'. The API leaves is_vpn out of the
// basics a capped key gets, which raise before they reach the middleware (the next test).
test('an answer without is_vpn is attached and read as a plan gap for a condition on it', async () => {
    const basics = { is_relay: false, is_tor: false };
    const warnings = [];
    const warn = stubClient(basics);
    const call = await serve((app) => app.use(vpndetection({
        client: warn.client, ipSelector: fixedIp, blockCondition: { isVpn: true }, onWarn: (m) => warnings.push(m),
    })));
    const res = await call();
    assert.equal(res.status, 200);
    assert.equal(res.body.error, null);
    assert.equal(res.body.attached, true);
    assert.equal(res.body.isVpn, null, 'absent, never false');
    assert.equal(warnings.filter((m) => /blockCondition names isVpn,/.test(m)).length, 1, warnings.join('; '));

    const strict = stubClient(basics);
    const throwing = await serve((app) => {
        app.use(vpndetection({
            client: strict.client, ipSelector: fixedIp, blockCondition: { isVpn: true }, onMissingField: 'throw',
        }));
        app.use((err, _req, res, _next) => {
            res.status(500).json({ message: err.message });
        });
    });
    const failed = await throwing();
    assert.equal(failed.status, 500);
    assert.match(failed.body.message, /blockCondition names isVpn,/);
});

// A capped lookup is a failed one: the base client raises quota_exceeded, so the request passes with no answer
// attached and no condition evaluated, failClosed refuses it, and the error log names quota_exceeded, once.
test('a capped lookup fails open with no answer, fails closed on request, and logs once', async () => {
    const capped = { is_relay: false, is_tor: false, cap_reached: true };
    const logs = [];
    const warnings = [];
    const open = stubClient(capped);
    const call = await serve((app) => app.use(vpndetection({
        client: open.client, ipSelector: fixedIp, blockCondition: { isVpn: true },
        onError: (m) => logs.push(m), onWarn: (m) => warnings.push(m),
    })));
    for (let i = 0; i < 3; i++) {
        const res = await call();
        assert.equal(res.status, 200, 'fails open');
        assert.equal(res.body.error, 'quota_exceeded');
        assert.equal(res.body.isVpn, null, 'no answer is attached');
    }
    assert.equal(logs.length, 1, logs.join('; '));
    assert.match(logs[0], /quota_exceeded/);
    assert.deepEqual(warnings, [], 'no condition was evaluated');

    const closedLogs = [];
    const closed = stubClient(capped);
    const refuse = await serve((app) => app.use(vpndetection({
        client: closed.client, ipSelector: fixedIp, blockCondition: { isVpn: true }, failClosed: true,
        onError: (m) => closedLogs.push(m),
    })));
    assert.equal((await refuse()).status, 403, 'failClosed refuses it');
    assert.equal(closedLogs.length, 1);

    const full = stubClient({ is_vpn: false, cap_reached: false });
    const quiet = [];
    const fine = await serve((app) => app.use(vpndetection({
        client: full.client, ipSelector: fixedIp, blockCondition: { isVpn: true }, onError: (m) => quiet.push(m),
    })));
    const ok = await fine();
    assert.equal(ok.status, 200);
    assert.equal(ok.body.error, null);
    assert.deepEqual(quiet, [], 'an uncapped request logs nothing');
});

// The test that matters. Every other assertion here would pass whether or not
// the selector is right, because a direct connection has nothing to confuse.
test('a forged X-Forwarded-For is ignored by default and honored only on request', async () => {
    const forgery = { 'x-forwarded-for': PUBLIC_IP };

    const plain = stubClient();
    const untrusting = await serve((app) => app.use(vpndetection({ client: plain.client })));
    const direct = await untrusting(forgery);
    assert.equal(direct.body.ip, '127.0.0.1',
        'with trust proxy off, req.ip is the socket peer and the header is a forgery');
    assert.deepEqual(plain.asked, [], 'and a bogon is answered locally, so nothing was asked');

    const trusting = stubClient();
    const trusted = await serve((app) => {
        app.set('trust proxy', true);
        app.use(vpndetection({ client: trusting.client }));
    });
    const viaTrust = await trusted(forgery);
    assert.equal(viaTrust.body.ip, PUBLIC_IP,
        'trust proxy is the application saying it believes the header');
    assert.deepEqual(trusting.asked, [PUBLIC_IP]);

    const explicit = stubClient();
    const viaSelector = await serve((app) => app.use(vpndetection({
        client: explicit.client, ipSelector: xffIpSelector(),
    })));
    assert.equal((await viaSelector(forgery)).body.ip, PUBLIC_IP);
    assert.deepEqual(explicit.asked, [PUBLIC_IP]);
});

test('a header selector reads the edge that writes it', async () => {
    const { client: client, asked: asked } = stubClient();
    const call = await serve((app) => app.use(vpndetection({
        client: client, ipSelector: headerIpSelector('CF-Connecting-IP'),
    })));
    assert.equal((await call({ 'cf-connecting-ip': '45.83.91.9' })).body.ip, '45.83.91.9');
    assert.equal((await call({})).body.ip, '127.0.0.1',
        'and falls back to req.ip when the edge did not write one');
    assert.deepEqual(asked, ['45.83.91.9']);
});

test('depth counts trusted hops from the right', async () => {
    const { client: client, asked: asked } = stubClient();
    const call = await serve((app) => app.use(vpndetection({
        client: client, ipSelector: xffIpSelector({ depth: 1 }),
    })));
    await call({ 'x-forwarded-for': `${PUBLIC_IP}, 70.41.3.18, 150.172.238.178` });
    assert.deepEqual(asked, ['150.172.238.178']);
});

// RFC 9110 5.3: a repeated field line is one list. A visitor's forged line comes first and the proxy's second,
// so the depth-1 selector must pick the proxy's entry from the second line, the last of the joined list. Express
// reads `req.headers`, where Node's http parser has already joined the lines with ", ", so nothing here is the
// adapter's own join: the test serves two real lines to prove it stays that way.
test('a repeated X-Forwarded-For is one list, and depth 1 picks the proxy\'s entry', async () => {
    const FORGED = '8.8.8.8';
    const PROXY_ENTRY = '150.172.238.178';
    for (const lines of [
        [`X-Forwarded-For: ${FORGED}`, `X-Forwarded-For: ${PROXY_ENTRY}`],
        [`X-Forwarded-For: ${FORGED}`, `X-Forwarded-For: 70.41.3.18, ${PROXY_ENTRY}`],
    ]) {
        const { client: client, asked: asked } = stubClient();
        const seen = [];
        const call = await serve((app) => {
            app.use((req, _res, next) => {
                seen.push(req.rawHeaders.filter((h, i) => i % 2 === 0 && h.toLowerCase() === 'x-forwarded-for').length);
                next();
            });
            app.use(vpndetection({ client: client, ipSelector: xffIpSelector({ depth: 1 }) }));
        });
        const res = await rawGet(call.port, lines);
        assert.deepEqual(seen, [2], 'the request really carried two X-Forwarded-For lines');
        assert.equal(res.status, 200);
        assert.deepEqual(asked, [PROXY_ENTRY], `${lines.join(' | ')}: the proxy's entry, never the forged first line's`);
        assert.equal(res.body.ip, PROXY_ENTRY);
        assert.equal(res.body.isBogon, false, 'a public address, looked up rather than answered locally');
    }
});

test('the default selector is req.ip', async () => {
    const { client: client } = stubClient();
    const call = await serve((app) => app.use(vpndetection({
        client: client, ipSelector: defaultIpSelector,
    })));
    assert.equal((await call()).body.ip, '127.0.0.1');
});

test('a private client address is answered locally and never blocks', async () => {
    const { client: client, asked: asked } = stubClient();
    const warnings = [];
    const call = await serve((app) => app.use(vpndetection({
        client: client, blockCondition: { isVpn: true }, onWarn: (m) => warnings.push(m),
    })));
    const res = await call();
    assert.equal(res.status, 200, 'local development must not lock you out of your own app');
    assert.equal(res.body.isBogon, true);
    assert.deepEqual(asked, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /not a public address/);
});

test('the deadline bounds the request rather than the visitor waiting on us', async () => {
    const hung = new VPNDetection({ retries: 0, fetch: () => new Promise(() => {}) });
    const call = await serve((app) => app.use(vpndetection({
        client: hung, ipSelector: fixedIp, timeoutMs: 150, blockCondition: { isVpn: true },
    })));
    const started = Date.now();
    const res = await call();
    assert.equal(res.status, 200);
    assert.equal(res.body.error, 'network');
    assert.ok(Date.now() - started < 3000, 'the visitor was held past the budget');
});

test('a condition that constrains nothing is refused at construction', () => {
    assert.throws(() => vpndetection({ blockCondition: { isVpn: false } }), /constrains nothing/);
    assert.throws(() => vpndetection({ blockCondition: {} }), /constrains nothing/);
});

// Through vpndetection 5.19.0 each was taken, and every request then passed as a failed lookup.
// Such an entry passed any answer, so a rule put together from optional settings refused every visitor.
test('a condition list with an entry that names nothing is refused at construction', () => {
    for (const blockCondition of [[{ isVpn: true }, { isTor: false }], [{ isVpn: true }, {}]]) {
        assert.throws(() => vpndetection({ apiKey: 'k', blockCondition: blockCondition }),
            /blockCondition\[1\] constrains nothing/);
    }
});

test('an onWarn that throws does not stop the app on a misspelled option', (t) => {
    t.mock.method(console, 'error', () => {});
    const onWarn = () => {
        throw new TypeError('this is undefined');
    };
    assert.equal(typeof vpndetection({ apiKey: 'k', blockConditon: { isVpn: true }, onWarn: onWarn }), 'function');
});

// The address is a path of its own on the API, where `myip` answers for the server's own address.
test('text that is no address is never sent, and the visitor passes unchecked', async () => {
    const { client, asked } = stubClient();
    const call = await serve((app) => app.use(vpndetection({
        client: client, blockCondition: { isVpn: true }, ipSelector: headerIpSelector('x-real-ip'),
    })));
    const answer = await call({ 'x-real-ip': 'myip' });
    assert.deepEqual([answer.status, answer.body.error], [200, 'bad_request']);
    assert.deepEqual(asked, []);
});

test('a timeout or retry count no lookup can run is refused at construction', () => {
    for (const options of [{ timeoutMs: 0 }, { timeoutMs: NaN }, { retries: -1 }, { retries: 1.5 }]) {
        assert.throws(() => vpndetection({ blockCondition: { isVpn: true }, ...options }),
            (err) => err.kind === 'bad_request', JSON.stringify(options));
    }
});

// A key it does not read did nothing: a misspelled `blockCondition` blocked nobody without a word.
test('a key the middleware does not read warns once at construction, naming the options', () => {
    const warned = [];
    vpndetection({ apiKey: 'key', blockConditon: { isVpn: true }, onWarn: (message) => warned.push(message) });
    assert.deepEqual(warned, [
        'vpndetection: unknown option "blockConditon", which does nothing. The options are allowBots, '
        + 'apiKey, baseUrl, blockCondition, cache, client, failClosed, ipSelector, onBlocked, onError, '
        + 'onMissingField, onWarn, retries, skip, timeoutMs.',
    ]);
});

test('every option it reads, onBlocked included, warns nothing at construction', () => {
    const warned = [];
    vpndetection({
        client: stubClient().client,
        apiKey: 'key',
        baseUrl: 'https://example.test',
        cache: false,
        timeoutMs: 1000,
        retries: 0,
        ipSelector: () => PUBLIC_IP,
        blockCondition: { isVpn: true },
        failClosed: false,
        allowBots: false,
        onMissingField: 'warn',
        skip: () => false,
        onWarn: (message) => warned.push(message),
        onError: () => {},
        onBlocked: (_req, res) => res.status(403).end(),
    });
    assert.deepEqual(warned, []);
});

// Built exactly as the README builds it: the README's `trust proxy`, and an API key
// from the environment and nothing else. Every other test passes a client, so none
// could see the middleware fail to start, or send no key, the README's way.
test('builds as the README does, with the key set and unset', async () => {
    const realFetch = globalThis.fetch;
    const savedKey = process.env.VPNDETECTION_API_KEY;
    const sent = [];
    globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        if (new URL(request.url).hostname !== 'api.vpndetection.io') {
            return realFetch(input, init);
        }
        sent.push({
            path: new URL(request.url).pathname, auth: request.headers.get('authorization'),
            agent: request.headers.get('user-agent'),
        });
        return new Response(JSON.stringify({ ip: PUBLIC_IP, is_vpn: true }), {
            status: 200, headers: { 'content-type': 'application/json' },
        });
    };
    try {
        for (const key of ['readme-key', undefined]) {
            if (key === undefined) {
                delete process.env.VPNDETECTION_API_KEY;
            } else {
                process.env.VPNDETECTION_API_KEY = key;
            }
            sent.length = 0;

            const app = express();
            app.set('trust proxy', 'loopback');
            const visitor = vpndetection({ apiKey: process.env.VPNDETECTION_API_KEY });
            app.post('/ads', visitor, (req, res) => {
                const result = req.vpndetection?.result;
                if (result?.isVpn) {
                    return res.status(202).json({ next: 'phone-code' });
                }
                res.status(201).json({ ad: 'posted', review: !result });
            });
            const server = await new Promise((resolve) => {
                const s = app.listen(0, '127.0.0.1', () => resolve(s));
            });
            servers.push(server);

            const res = await realFetch(`http://127.0.0.1:${server.address().port}/ads`, {
                method: 'POST', headers: { 'x-forwarded-for': PUBLIC_IP },
            });
            assert.equal(res.status, 202, `key ${key}`);
            assert.deepEqual(await res.json(), { next: 'phone-code' }, `key ${key}`);
            assert.deepEqual(sent, [{
                path: `/${PUBLIC_IP}`, auth: key === undefined ? null : `Bearer ${key}`,
                agent: `vpndetection-nodejs/${BASE_VERSION}`,
            }]);
        }
    } finally {
        globalThis.fetch = realFetch;
        if (savedKey === undefined) {
            delete process.env.VPNDETECTION_API_KEY;
        } else {
            process.env.VPNDETECTION_API_KEY = savedKey;
        }
    }
});

// allowBots as the README builds it, behind `trust proxy` with a public visitor:
// the agent that reaches the API is the visitor's own, a verified crawler passes
// the condition it meets, a spoofed or not_bot one is refused, and off sends none.
test('allowBots sends the visitor\'s User-Agent and lets only a verified crawler through', async () => {
    const realFetch = globalThis.fetch;
    const googlebot = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
    const sent = [];
    let verdict = 'verified';
    globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.hostname !== 'api.vpndetection.io') {
            return realFetch(input, init);
        }
        const agent = url.searchParams.get('user_agent');
        sent.push({ path: url.pathname, agent: agent });
        return new Response(JSON.stringify({
            ip: PUBLIC_IP, is_vpn: false, is_bot: true,
            ...(agent === null ? {} : { user_agent: { agent: 'Googlebot', kind: 'bot', verdict: verdict } }),
        }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const start = async (options) => {
        const app = express();
        app.set('trust proxy', 'loopback');
        app.use(vpndetection({ apiKey: 'readme-key', cache: false, onWarn: () => {}, ...options }));
        app.get('/', (req, res) => res.json({ verdict: req.vpndetection.result.userAgent?.verdict ?? null }));
        const server = await new Promise((resolve) => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        servers.push(server);
        return server.address().port;
    };
    // Node's http sends no User-Agent of its own, where fetch sends `node`.
    const get = (port, headers) => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: port, path: '/', headers: { 'x-forwarded-for': PUBLIC_IP, ...headers } },
            (res) => {
                res.resume();
                res.on('end', () => resolve(res.statusCode));
            }).on('error', reject);
    });
    try {
        const on = await start({ blockCondition: { isBot: true }, allowBots: true });
        for (const [v, status] of [['verified', 200], ['spoofed', 403], ['not_bot', 403], ['unverifiable', 403]]) {
            verdict = v;
            sent.length = 0;
            assert.equal(await get(on, { 'user-agent': googlebot }), status, v);
            assert.deepEqual(sent, [{ path: `/${PUBLIC_IP}`, agent: googlebot }], `${v}: the visitor's own agent arrived`);
        }
        verdict = 'verified';
        for (const headers of [{}, { 'user-agent': '' }]) {
            sent.length = 0;
            assert.equal(await get(on, headers), 403, JSON.stringify(headers));
            assert.deepEqual(sent, [{ path: `/${PUBLIC_IP}`, agent: null }], `${JSON.stringify(headers)} sends none`);
        }
        const off = await start({ blockCondition: { isBot: true } });
        sent.length = 0;
        assert.equal(await get(off, { 'user-agent': googlebot }), 403);
        assert.deepEqual(sent, [{ path: `/${PUBLIC_IP}`, agent: null }], 'off sends none');
        const forged = await start({ blockCondition: { userAgent: { verdict: 'spoofed' } }, allowBots: true });
        verdict = 'spoofed';
        assert.equal(await get(forged, { 'user-agent': googlebot }), 403);
        verdict = 'verified';
        assert.equal(await get(forged, { 'user-agent': googlebot }), 200);
    } finally {
        globalThis.fetch = realFetch;
    }
});

// A bogon peer is no plan gap. Local development reaches the app from the loopback, or from a private
// address through a proxy, with a crawler's User-Agent, and the answer made locally carries no verdict:
// under onMissingField 'throw' that request was a 500, and under 'warn' it logged that the plan lacks
// the member. Built as the README builds it, with the request's address a bogon: the loopback socket
// itself, and a private and a loopback address from behind `trust proxy`.
test('a bogon peer sending a crawler agent is no plan gap, whether onMissingField throws or warns', async () => {
    const realFetch = globalThis.fetch;
    const googlebot = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
    const sent = [];
    globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        if (new URL(request.url).hostname !== 'api.vpndetection.io') {
            return realFetch(input, init);
        }
        sent.push(new URL(request.url).pathname);
        return new Response('{}', { status: 500 });
    };
    const problems = [];
    try {
        for (const peer of [undefined, '10.0.0.1', '::1']) {
            for (const action of ['throw', 'warn']) {
                const label = `${peer ?? '127.0.0.1'}, ${action}`;
                const warnings = [];
                const app = express();
                app.set('trust proxy', 'loopback');
                app.use(vpndetection({
                    apiKey: 'readme-key', cache: false, allowBots: true, blockCondition: { userAgent: { verdict: 'spoofed' } },
                    onMissingField: action, onWarn: (m) => warnings.push(m),
                }));
                app.get('/', (req, res) => res.json({ bogon: req.vpndetection.result.isBogon, ip: req.vpndetection.ip }));
                const server = await new Promise((resolve) => {
                    const s = app.listen(0, '127.0.0.1', () => resolve(s));
                });
                servers.push(server);
                // Node's http sends no User-Agent of its own, where fetch sends `node`.
                const [status, body] = await new Promise((resolve, reject) => {
                    http.get({
                        host: '127.0.0.1', port: server.address().port, path: '/',
                        headers: { 'user-agent': googlebot, ...(peer === undefined ? {} : { 'x-forwarded-for': peer }) },
                    }, (res) => {
                        let text = '';
                        res.on('data', (chunk) => { text += chunk; });
                        res.on('end', () => resolve([res.statusCode, text]));
                    }).on('error', reject);
                });
                if (status !== 200) {
                    problems.push(`${label}: answered ${status}: ${body.slice(0, 200)}`);
                } else if (JSON.parse(body).bogon !== true) {
                    problems.push(`${label}: not answered as a bogon: ${body}`);
                }
                for (const message of warnings.filter((m) => !/not a public address/.test(m))) {
                    problems.push(`${label}: warned of a plan gap: ${message}`);
                }
            }
        }
    } finally {
        globalThis.fetch = realFetch;
    }
    assert.deepEqual(sent, [], 'a bogon never reaches the API');
    assert.deepEqual(problems, []);
});

// Some proxies write a visitor's address with its port, which `trust proxy` hands on as `req.ip`.
test('an address written with its port is checked, and refused', async () => {
    const { client, asked } = stubClient();
    const call = await serve((app) => {
        app.set('trust proxy', true);
        app.use(vpndetection({ client: client, blockCondition: { isVpn: true } }));
    });
    assert.equal((await call({ 'x-forwarded-for': `${PUBLIC_IP}:51234` })).status, 403);
    assert.deepEqual(asked, [PUBLIC_IP]);
});
