// An onBlocked of the app's that throws, or rejects, is the app's error to answer. Through 3.0.2 it was
// an unhandled rejection: the process went down and the request it was refusing never got a response.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import express from 'express';
import { VPNDetection } from 'vpndetection';

import { vpndetection } from '../dist/index.js';

const PUBLIC_IP = '45.83.91.1';
const servers = [];

after(() => {
    for (const s of servers) {
        s.close();
    }
});

const client = new VPNDetection({
    cache: false,
    retries: 0,
    fetch: async (input) => {
        const ip = decodeURIComponent(new URL(typeof input === 'string' ? input : input.url).pathname.slice(1));
        return new Response(JSON.stringify({ ip: ip, is_vpn: true }), {
            status: 200, headers: { 'content-type': 'application/json' },
        });
    },
});

async function get(onBlocked) {
    const app = express();
    app.use(vpndetection({
        client: client, ipSelector: () => PUBLIC_IP, blockCondition: { isVpn: true }, onBlocked: onBlocked,
    }));
    app.get('/', (req, res) => res.send('reached the route'));
    app.use((err, req, res, next) => res.status(500).send(`handled: ${err.message}`));
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    servers.push(server);
    const res = await fetch(`http://127.0.0.1:${server.address().port}/`, { signal: AbortSignal.timeout(3000) });
    return { status: res.status, text: await res.text() };
}

test('an onBlocked that throws reaches the app\'s error handler, whether it throws or rejects', async () => {
    const unhandled = [];
    const record = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', record);
    try {
        const thrown = await get(() => {
            throw new Error('no view engine');
        }).catch((err) => ({ status: 0, text: String(err.name) }));
        assert.deepEqual(thrown, { status: 500, text: 'handled: no view engine' }, 'a throw');
        const rejected = await get(async () => {
            throw new Error('audit log down');
        }).catch((err) => ({ status: 0, text: String(err.name) }));
        assert.deepEqual(rejected, { status: 500, text: 'handled: audit log down' }, 'a rejection');
        assert.deepEqual(unhandled, [], 'nothing was left unhandled');
    } finally {
        process.off('unhandledRejection', record);
    }
});

test('an onBlocked that answers still refuses the request, and one that is async is waited for', async () => {
    const sync = await get((req, res) => res.status(403).send('blocked'));
    assert.deepEqual(sync, { status: 403, text: 'blocked' });
    const later = await get(async (req, res) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        res.status(403).send('blocked later');
    });
    assert.deepEqual(later, { status: 403, text: 'blocked later' });
});

// Express reads no value, 'route' and 'router' passed to next as "carry on", which would run the route the
// visitor was being refused.
test('an onBlocked that rejects with nothing, or with a word next reads, still refuses the request', async () => {
    for (const reason of [undefined, null, '', 'route', 'router']) {
        const res = await get(() => Promise.reject(reason));
        assert.equal(res.status, 500, `${JSON.stringify(reason)}: ${res.text}`);
        assert.match(res.text, /^handled: /);
    }
});
