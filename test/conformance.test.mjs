// The shared conformance corpus, asserted through a real Express app rather
// than against the core directly. The core has its own suite in the client
// SDK; what this adds is proof that the adapter wires it up - that a matching
// condition actually refuses the request and a plan gap actually surfaces.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { after, test } from 'node:test';

import express from 'express';
import { VPNDetection } from 'vpndetection';

import { vpndetection } from '../dist/index.js';

const data = JSON.parse(readFileSync(new URL('../testdata/testdata.json', import.meta.url), 'utf8'));
const servers = [];

after(() => {
    for (const s of servers) {
        s.close();
    }
});

// The corpus speaks the wire's names so every language can read it. Only the
// top-level members are renamed, exactly as a response is: the detail objects
// keep their wire keys in this SDK too.
const MEMBER = {
    is_vpn: 'isVpn', is_hosting: 'isHosting', is_relay: 'isRelay', is_tor: 'isTor',
    is_cdn: 'isCdn', is_resproxy: 'isResproxy', is_dcproxy: 'isDcproxy', is_mobproxy: 'isMobproxy',
    is_ispproxy: 'isIspproxy', is_pubproxy: 'isPubproxy',
};

function toIdiom(condition) {
    if (Array.isArray(condition)) {
        return condition.map(toIdiom);
    }
    return Object.fromEntries(Object.entries(condition).map(([k, v]) => [MEMBER[k] ?? k, v]));
}

async function serve(options, before) {
    const app = express();
    if (before !== undefined) {
        app.use((req, res, next) => {
            before(req);
            next();
        });
    }
    app.use(vpndetection(options));
    app.get('/', (req, res) => res.json({ lookup: req.vpndetection ?? null }));
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    servers.push(server);
    return `http://127.0.0.1:${server.address().port}/`;
}

for (const c of data.middleware.conditions) {
    test(`corpus: ${c.name}`, async () => {
        const ip = c.bogon ?? c.body.ip;
        const client = new VPNDetection({
            cache: false,
            retries: 0,
            fetch: async () => new Response(JSON.stringify(c.body ?? {}), {
                status: 200, headers: { 'content-type': 'application/json' },
            }),
        });
        const warnings = [];
        const url = await serve({
            client: client,
            ipSelector: () => ip,
            blockCondition: toIdiom(c.condition),
            onWarn: (m) => warnings.push(m),
        });
        const res = await fetch(url);

        assert.equal(res.status, c.expect.blocked ? 403 : 200, c.why);
        if (!c.expect.blocked) {
            // A 200 alone passes with the middleware removed: the answer it attached is the proof.
            const { lookup } = await res.json();
            assert.equal(lookup?.ip, ip, c.why);
            assert.equal(lookup.result?.ip, ip, c.why);
            // A bogon is answered locally with every flag false; a served answer reads is_vpn as sent, absent when not.
            assert.equal(lookup.result.isVpn, c.bogon === undefined ? c.body.is_vpn : false, c.why);
            assert.equal(lookup.blocked, false, c.why);
        }
        const missing = c.expect.missing.map((m) => MEMBER[m] ?? m);
        const reported = warnings.filter((w) => w.includes('does not include'));
        assert.equal(reported.length, missing.length === 0 ? 0 : 1, c.why);
        for (const member of missing) {
            assert.match(reported[0], new RegExp(member), c.why);
        }
    });
}

for (const c of data.middleware.invalidConditions) {
    test(`corpus: refuses ${c.name}`, () => {
        assert.throws(
            () => vpndetection({ blockCondition: toIdiom(c.condition) }),
            /constrains nothing/,
            c.why,
        );
    });
}

// A capped lookup is a failed one: nothing is attached but the error and no condition is evaluated, so it
// passes (failClosed refuses it), and it is logged at error level, naming quota_exceeded, once a minute.
test('corpus: a capped lookup is a failed lookup', async () => {
    const c = data.middleware.capped;
    const capped = () => new VPNDetection({
        cache: false, retries: 0, apiKey: 'key',
        fetch: async () => new Response(JSON.stringify(c.body), {
            status: 200, headers: { 'content-type': 'application/json' },
        }),
    });
    const logs = [];
    const warnings = [];
    const open = await serve({
        client: capped(), ipSelector: () => c.body.ip, blockCondition: toIdiom(c.condition),
        onError: (m) => logs.push(m), onWarn: (m) => warnings.push(m),
    });
    for (let i = 0; i < 4; i++) {
        const res = await fetch(open);
        assert.equal(res.status === 200, c.expect.failOpen.passes, c.why);
        const { lookup } = await res.json();
        assert.equal(lookup?.result !== undefined, c.expect.failOpen.attached, c.why);
        assert.equal(lookup?.error?.kind, 'quota_exceeded', c.why);
        assert.equal(lookup?.blocked, false, c.why);
    }
    assert.equal(logs.length, 1, `one log a minute, not one per request: ${logs.join('; ')}`);
    assert.match(logs[0], new RegExp(c.expect.log.names), c.why);
    assert.deepEqual(warnings, [], 'no condition was evaluated, so no plan gap is reported');

    const closed = await serve({
        client: capped(), ipSelector: () => c.body.ip, blockCondition: toIdiom(c.condition), failClosed: true,
        onError: () => {},
    });
    assert.equal((await fetch(closed)).status === 200, c.expect.failClosed.passes, c.why);
});

// A key past its quota is refused with a 429 quota_exceeded, with no Retry-After and no answer (the corpus's
// `quotaSpent`), served here by a local origin. It is a failed lookup like the capped one: nothing is
// attached but the error and no condition is evaluated, so it passes (failClosed refuses it), and it is logged at
// error level, naming quota_exceeded, once a minute however many requests it fails. A failure that is not a spent
// quota writes no such line.
test('corpus: a spent quota is a failed lookup, logged once a minute', async (t) => {
    const c = data.middleware.quotaSpent;
    const ip = '45.83.91.1';
    let spent = true;
    const origin = createServer((incoming, outgoing) => {
        incoming.resume();
        const [status, headers, body] = spent ? [c.status, c.headers, c.body] : [500, {}, { error: 'boom' }];
        outgoing.writeHead(status, { 'content-type': 'application/json', ...headers });
        outgoing.end(JSON.stringify(body));
    });
    await new Promise((resolve) => origin.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        origin.close();
        origin.closeAllConnections();
    });
    const client = () => new VPNDetection({
        cache: false, retries: 0, apiKey: 'key', baseUrl: `http://127.0.0.1:${origin.address().port}`,
    });
    const logs = [];
    const warnings = [];
    const open = await serve({
        client: client(), ipSelector: () => ip, blockCondition: toIdiom(c.condition),
        onError: (m) => logs.push(m), onWarn: (m) => warnings.push(m),
    });
    for (let i = 0; i < 4; i++) {
        const res = await fetch(open);
        assert.equal(res.status === 200, c.expect.failOpen.passes, c.why);
        const { lookup } = await res.json();
        assert.equal(lookup?.result !== undefined, c.expect.failOpen.attached, c.why);
        assert.equal(lookup?.error?.kind, 'quota_exceeded', c.why);
        assert.equal(lookup?.error?.status, 429, c.why);
        assert.equal(lookup?.blocked, false, c.why);
    }
    assert.equal(logs.length, 1, `one log a minute, not one per request: ${logs.join('; ')}`);
    assert.match(logs[0], new RegExp(c.expect.log.names), c.why);
    assert.deepEqual(warnings, [], 'no condition was evaluated, so no plan gap is reported');

    const closed = await serve({
        client: client(), ipSelector: () => ip, blockCondition: toIdiom(c.condition), failClosed: true,
        onError: () => {},
    });
    assert.equal((await fetch(closed)).status === 200, c.expect.failClosed.passes, c.why);

    // The default sink is console.error, where the corpus asks for error level.
    const seen = [];
    t.mock.method(console, 'error', (m) => seen.push(m));
    const bare = await serve({ client: client(), ipSelector: () => ip, blockCondition: toIdiom(c.condition) });
    for (let i = 0; i < 3; i++) {
        await fetch(bare);
    }
    assert.equal(seen.length, 1, seen.join('; '));
    assert.match(seen[0], new RegExp(c.expect.log.names), c.why);

    // Any other failure writes no such line.
    spent = false;
    const quiet = [];
    const other = await serve({
        client: client(), ipSelector: () => ip, blockCondition: toIdiom(c.condition), onError: (m) => quiet.push(m),
    });
    for (let i = 0; i < 3; i++) {
        const res = await fetch(other);
        assert.equal(res.status, 200, 'it fails open');
        assert.equal((await res.json()).lookup.error.kind, 'server_error');
    }
    assert.deepEqual(quiet, [], 'a failure that is not a spent quota writes no such line');
});

test('the corpus is the one emitted for this repo', () => {
    assert.ok(data.middleware.conditions.length > 0, 'no middleware corpus - run emit.mjs');
    assert.ok(data.isBogon.length > 0, 'no bogon corpus - run emit.mjs');
});

// A lookup that fails lets the request through, so a refused key or an outage is said, once a minute, and never
// with a word of the answer or of the request.
const FAILED = data.middleware.failedLookups;
const VISITOR = '146.70.116.130';

function failing(c) {
    return new VPNDetection({
        cache: false,
        retries: 0,
        fetch: async () => new Response(JSON.stringify(c.body), {
            status: c.status, headers: { 'content-type': 'application/json', ...c.headers },
        }),
    });
}

for (const c of FAILED.cases) {
    test(`corpus: a failed lookup, ${c.name}`, async () => {
        for (const failClosed of [false, true]) {
            const said = { warn: [], error: [] };
            const url = await serve({
                client: failing(c),
                ipSelector: () => VISITOR,
                blockCondition: toIdiom(FAILED.condition),
                failClosed: failClosed,
                onWarn: (m) => said.warn.push(m),
                onError: (m) => said.error.push(m),
            });
            for (let i = 0; i < 3; i++) {
                const res = await fetch(url, { headers: { 'user-agent': 'visitor-marker' } });
                const passes = failClosed ? FAILED.expect.failClosed.passes : FAILED.expect.failOpen.passes;
                assert.equal(res.status, passes ? 200 : 403, FAILED.why);
                if (passes) {
                    const { lookup } = await res.json();
                    assert.equal(lookup.result !== undefined, FAILED.expect.failOpen.attached, FAILED.why);
                    assert.equal(lookup.error.kind, c.log?.names ?? 'bad_request', FAILED.why);
                }
            }
            const found = [...said.warn, ...said.error];
            if (c.log === null) {
                assert.deepEqual(found, [], FAILED.why);
                continue;
            }
            assert.equal(said[c.log.level].length, 1, `${FAILED.why} ${found.join(' | ')}`);
            assert.equal(found.length, 1, found.join(' | '));
            assert.ok(found[0].includes(c.log.names), found[0]);
            assert.ok(found[0].includes(failClosed ? 'refused' : 'let through'), found[0]);
            for (const text of [c.body.error, c.body.rc, VISITOR, 'visitor-marker']) {
                assert.ok(text === undefined || !found[0].includes(text), `${found[0]} holds ${text}`);
            }
        }
    });
}

test('corpus: no API key is warned of once, when the middleware is built', () => {
    const { keys, warnings, names, why } = data.middleware.noKey;
    for (const key of keys) {
        const warned = [];
        vpndetection({ apiKey: key, onWarn: (m) => warned.push(m) });
        assert.equal(warned.length, warnings, `${why} (${JSON.stringify(key)})`);
        assert.ok(warned[0].includes(names), warned[0]);
    }
    const warned = [];
    vpndetection({ client: new VPNDetection(), onWarn: (m) => warned.push(m) });
    assert.deepEqual(warned, [], why);
});

const LONG = data.middleware.longAgent;

for (const agent of LONG.agents) {
    test(`corpus: a long agent repeating ${JSON.stringify(agent.repeat)} is cut to ${agent.sentBytes} bytes`, async () => {
        const full = agent.prefix + agent.repeat.repeat(agent.times);
        const body = data.lookup.find((c) => c.name === 'free-key-full-answer').body;
        const sent = [];
        const client = new VPNDetection({
            cache: false,
            retries: 0,
            fetch: async (input) => {
                sent.push(new URL(typeof input === 'string' ? input : input.url).searchParams.get('user_agent'));
                return new Response(JSON.stringify({ ...body, ip: LONG.ip, is_vpn: true }), {
                    status: 200, headers: { 'content-type': 'application/json' },
                });
            },
        });
        const options = {
            client: client, ipSelector: () => LONG.ip, blockCondition: toIdiom(LONG.condition), allowBots: true,
            onWarn: () => {},
        };
        // A character past ASCII can't go on the wire as itself, so it is put on the request ahead of the
        // middleware, as an app rewriting the header would.
        const wire = /^[\x20-\x7e]*$/.test(full);
        const url = await serve(options, wire ? undefined : (req) => {
            req.headers['user-agent'] = full;
        });
        const res = await fetch(url, { headers: wire ? { 'user-agent': full } : {} });

        assert.equal(res.status, LONG.expect.blocked ? 403 : 200, LONG.why);
        assert.equal(sent.length, LONG.expect.requests, LONG.why);
        assert.equal(Buffer.byteLength(sent[0]), agent.sentBytes, LONG.why);
        assert.ok(full.startsWith(sent[0]), LONG.why);
    });
}
