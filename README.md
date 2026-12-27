# [<img src="https://s3.vpndetection.io/vpndetection-public/brand/mark.svg" alt="VPNDetection" height="28"/>](https://vpndetection.io/?utm_source=readme&utm_medium=referral&utm_campaign=sdk-nodejs-expressjs) VPNDetection Express Middleware

[![npm](https://img.shields.io/npm/v/vpndetection-express.svg)](https://www.npmjs.com/package/vpndetection-express)
[![license](https://img.shields.io/npm/l/vpndetection-express.svg)](LICENSE)

Express middleware that looks each visitor up and puts the answer on the request, so a route can refuse Tor or ask a VPN user for more. The answers come from the [VPNDetection](https://vpndetection.io/?utm_source=readme&utm_medium=referral&utm_campaign=sdk-nodejs-expressjs) API, which says whether an address is a VPN, a proxy, Tor, a privacy relay or a server. Nobody is refused until you say so.

## Getting Started

```bash
npm install express vpndetection-express
```

It runs on Node.js 22 or newer with Express 4.18 or newer, 5 included, and comes with TypeScript types. The app below reads your key from `VPNDETECTION_API_KEY`, and [a free one](https://app.vpndetection.io/auth/signup?utm_source=readme&utm_medium=referral&utm_campaign=sdk-nodejs-expressjs) is enough (no card).

Anyone may read the ads on a classifieds site. Where a visitor comes from starts to matter when they post one, so this app looks them up on that route and nowhere else. Save it as `ads.mjs`:

```js
import express from 'express';
import { vpndetection } from 'vpndetection-express';

const app = express();
app.set('trust proxy', 'loopback'); // nginx runs on this machine

const visitor = vpndetection({ apiKey: process.env.VPNDETECTION_API_KEY });

function decide(result) {
    if (!result) return 'record';       // no answer came: post the ad, and have someone read it
    if (result.isRelay) return 'allow'; // an iPhone on Private Relay, or an office's gateway
    if (result.isTor) return 'refuse';
    if (result.isVpn) return 'ask';
    return 'allow';
}

app.post('/ads', visitor, (req, res) => {
    const outcome = decide(req.vpndetection?.result);
    if (outcome === 'refuse') return res.status(403).json({ error: 'You can read ads over Tor, but not post one.' });
    if (outcome === 'ask') return res.status(202).json({ next: 'phone-code' });
    if (outcome === 'record') console.warn('ad not checked:', req.vpndetection?.error?.kind);
    res.status(201).json({ ad: 'posted', review: outcome === 'record' });
});

app.listen(3000);
```

Start it with `node ads.mjs`. The app believes a proxy on this machine, so from this machine you can be anyone. Here is somebody on ExpressVPN, in Istanbul:

```bash
curl -X POST -H 'X-Forwarded-For: 168.222.67.123' http://localhost:3000/ads
```

```json
{"next":"phone-code"}
```

Send `23.129.64.131`, a Tor node, for the `403`, and `104.28.67.253`, iCloud Private Relay in South Korea, to see the ad posted.

`decide` begins with the visitor nobody could check, because a failed lookup leaves no `result`. A handler that reads `req.vpndetection.result.isVpn` directly runs fine for months, and then your quota runs out and it throws at everyone.

## Tell Express about your proxy first

The middleware asks about `req.ip`. To Express that is whoever opened the connection, unless `trust proxy` names machines that may speak for somebody else. Forget it behind nginx and each of your visitors is nginx. Nobody is ever on a VPN, and all you see is this line, once, in the log:

```text
[vpndetection] resolved the client address as 127.0.0.1, which is not a public address. [...]
```

On your laptop that's as it should be. In production it means one of these is missing:

| What visitors come through | What to set |
| --- | --- |
| nginx or Caddy on the same machine | `app.set('trust proxy', 'loopback')` |
| A load balancer | `app.set('trust proxy', '10.0.0.0/8')`, with the subnet yours is in |
| A CDN, with no way around it | `ipSelector: headerIpSelector('CF-Connecting-IP')`, imported from this package, with the header your CDN writes |
| Nothing, they reach Node.js directly | Nothing, `req.ip` is right |

nginx also has to be told to pass the visitor on, with `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`. Leave it out and the header arrives exactly as the visitor sent it.

A proxy with a public address doesn't even get you the line in the log. Every visitor is then that one server, and a rule against servers refuses them all.

**Name the proxy, and don't set `true` or a number.** With `true` you get the first entry of `X-Forwarded-For`, which is whatever the visitor put there, since most proxies add theirs to the end. A number trusts anyone who finds a way to the app past your proxy. So does a CDN's header, which is why that way has to be closed first.

`ipSelector` can also be a function of yours, from a request to an address, or `xffIpSelector({ depth: 1 })`, which counts the entries of `X-Forwarded-For` from the right. What each CDN and load balancer does to that header is in [the visitor's address](https://docs.vpndetection.io/get-started/visitor-address?utm_source=readme&utm_medium=referral&utm_campaign=sdk-nodejs-expressjs).

## Refuse before a route runs

Where you make no exceptions, leave the refusing to the middleware:

```js
app.use(['/ads', '/messages'], vpndetection({
    apiKey: process.env.VPNDETECTION_API_KEY,
    blockCondition: { isTor: true },
    onBlocked: (req, res) => res.status(403).send('This part of the site is closed to Tor.'),
}));
```

`onBlocked` answers in place of your route, so it has to end the response. One that only writes to a log leaves the browser waiting. If it throws, the error goes to your error handler. Without `onBlocked`, the visitor gets a `403` and `{"error":"access denied"}`.

A condition has the shape of an answer. Everything inside one has to match, and in a list of them, one is enough:

```js
blockCondition: [{ isTor: true }, { isVpn: true }]
blockCondition: { isVpn: true, asn: { asn: [9009, 212238] } }     // a VPN, on either of these networks
blockCondition: { ispproxy: { confidence: ['medium', 'high'] } }  // an ISP proxy, if we're fairly sure
```

"Unless" can't be written, because `false` is ignored. `{ isHosting: true, isRelay: false }` refuses every server, and with them the iPhone users whose relay runs on one. An exception belongs in the route, where `decide` has it.

The last one takes [a plan that answers `ispproxy`](https://vpndetection.io/pricing?utm_source=readme&utm_medium=referral&utm_campaign=sdk-nodejs-expressjs). On any other plan it matches nobody. When a flag, a whole object or a detail inside one, such as `location.city` or `vpn.confidence`, is missing like that, you get one warning that names it. [What a block condition can say](https://docs.vpndetection.io/get-started/web-apps?utm_source=readme&utm_medium=referral&utm_campaign=sdk-nodejs-expressjs#what-a-block-condition-can-say) has the rest.

## Mount it late, and on few routes

An address costs one lookup when it first shows up, and none for the next hour. The visitor waits while that runs, up to 2.5 seconds, and it isn't tried twice. Express goes through what you mount in order, so in `ads.mjs`, whatever needs no check goes above the rest:

```js
app.use(express.static('public')); // a logo needs no lookup

app.post('/messages', visitor, sendMessage);
app.use('/account', visitor, account); // any method, and every path below /account
```

On the whole app, `app.use(visitor)` also looks up everyone who asks for a page you don't have, and scanners ask for those all night.

All these routes share one `visitor`, and so one cache. If two of them need different conditions, call `vpndetection()` twice and hand both the same [`VPNDetection` client](https://docs.vpndetection.io/sdks/nodejs?utm_source=readme&utm_medium=referral&utm_campaign=sdk-nodejs-expressjs), as `client`.

`skip: (req) => req.method === 'GET'` leaves requests out by what they are. (Under a mounted path, Express cuts that path off `req.path`, so compare `req.originalUrl`.) A skipped request has no `req.vpndetection`, which is why TypeScript makes you write the `?.`.

With millions of different visitors a day, look them up in [a file on your own disk](https://docs.vpndetection.io/get-started/api-or-database?utm_source=readme&utm_medium=referral&utm_campaign=sdk-nodejs-expressjs) instead.

## When no answer comes

The visitor goes through, whatever the condition says, and `req.vpndetection.error.kind` has the reason. The log says so too, at most once a minute: as an error for a used-up quota (`quota_exceeded`) or a refused key (`unauthorized`, `forbidden`), and as a warning for a timeout (`network`), a server error or a rate limit. A `bad_request` isn't logged, since a visitor can cause one, except a 404: your `baseUrl` is wrong then, and it's logged as an error. With no `apiKey` and no `client`, a warning says so when the app starts.

`failClosed: true` turns visitors away until answers come back. With a mistyped key that is everybody except you on your laptop, whose private address needs no lookup, so read [the go-live checklist](https://docs.vpndetection.io/get-started/production?utm_source=readme&utm_medium=referral&utm_campaign=sdk-nodejs-expressjs) before you set it.

## Refuse bots, but not Googlebot

```js
app.use(vpndetection({
    apiKey: process.env.VPNDETECTION_API_KEY,
    allowBots: true,
    blockCondition: [{ isBot: true }, { userAgent: { verdict: 'spoofed' } }],
}));
```

With `allowBots`, a visitor who claims to be a crawler has the claim checked against the address. If it holds, no condition can refuse them, and that goes for Stripe's webhooks as much as for Googlebot. The second condition is for the ones who made the claim up. This takes a paid plan that answers the verdict; on any other, no crawler gets past a condition. One address gets four such claims checked an hour, so making up a new name for every request doesn't eat your quota. A fifth isn't checked, so the second condition can't refuse it. `req.vpndetection.agentWithheld` is then `true`, so your own code can tell that apart from a plan without the verdict.

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `apiKey` | none | Your key |
| `client` | a new one | A `VPNDetection` client you already have, used with its own key and cache |
| `ipSelector` | `req.ip` | Finds the visitor's address |
| `blockCondition` | none | Who is refused before the route, one condition or a list |
| `onBlocked` | a `403` in JSON | Answers the ones refused: `(req, res, lookup)` |
| `skip` | none | Leaves a request alone when it returns `true` |
| `allowBots` | `false` | Lets a proven crawler past the condition |
| `failClosed` | `false` | Refuses when there's no answer |
| `timeoutMs` | `2500` | The longest a visitor waits for one lookup |
| `retries` | `0` | Further tries, each as long again |
| `cache` | 10,000 addresses, an hour | `{ max, ttlMs }`, or `false` for none |
| `baseUrl` | our API | Asks a server of yours instead, to rehearse a failure |
| `onMissingField` | `'warn'` | What to do about a condition on a field your plan lacks. `'throw'` fails the request with your app's `500`, so keep it for tests. `'ignore'` keeps quiet |
| `onWarn`, `onError` | `console.warn`, `console.error` | Take each message, for your own logger |

A misspelled option does nothing, so a warning names it when the app starts. A condition with nothing left in it, `{}` or `{ isVpn: false }`, would refuse everybody, so with one of those the app doesn't start.

## When a field is missing

`undefined` means your plan doesn't answer that field, so nobody looked, while `false` means we looked and it isn't so. An `if` can't tell the two apart, so [know which fields you have](https://docs.vpndetection.io/get-started/plans-and-fields?utm_source=readme&utm_medium=referral&utm_campaign=sdk-nodejs-expressjs#a-missing-field-is-not-false).

```js
result.isHosting === true   // a server
result.isHosting === false  // checked, and not a server
```

## Other Libraries

There are official VPNDetection client libraries available for many languages including PHP, Python, Go, Java, Ruby, and many popular frameworks such as Django, Rails, and Laravel. See our GitHub at https://github.com/vpndetection-io for more.

## About VPNDetection

VPN Detection API: Accurate anonymity detection identifying VPNs, residential proxies, hosting servers, Tor nodes, CDNs, relays and more.

[<picture><source media="(prefers-color-scheme: dark)" srcset="https://s3.vpndetection.io/vpndetection-public/brand/logo-dark.svg"><img src="https://s3.vpndetection.io/vpndetection-public/brand/logo.svg" alt="VPNDetection" height="40"/></picture>](https://vpndetection.io/?utm_source=readme&utm_medium=referral&utm_campaign=sdk-nodejs-expressjs)

## License

This project is licensed under the [MIT License](LICENSE).
