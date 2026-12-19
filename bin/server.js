#!/usr/bin/env node

/**
 * @type {any}
 */
const WebSocket = require('ws')
const http = require('http')
const wss = new WebSocket.Server({ noServer: true })
const setupWSConnection = require('./utils.js').setupWSConnection
// SST: performance measure
const os 	= require('os');
// SST: notifications
const subscriptions = require('./utils.js').subscriptions
const notifications = require('./utils.js').notifications
const hostAndPort = require('./utils.js').hostAndPort

// SST: process-wide safety net — log instead of dying
process.on('uncaughtException', err => console.error('uncaughtException', err))
process.on('unhandledRejection', err => console.error('unhandledRejection', err))

const host = process.env.HOST || 'localhost'
// SST: changed from fallback 1234 to 80
const port = process.env.PORT || 80
// SST: changed
// removed: wss://webrtc.peerweb.site
const providerFallbacks = JSON.parse(process.env.PROVIDER_FALLBACKS || `[
  ["websocket", ["wss://heroku.decentral.ninja", "wss://websocket.peerweb.site", "wss://websocket-two.peerweb.site"]],
  ["webrtc", ["wss://webrtc-two.peerweb.site"]]
]`) // pangolin providers + utils vapid key pass by process.env.-variable-
// SST: changed
const customMessage = process.env.CUSTOM_MESSAGE || 'This is my websocket provider.'
// SST: feed the origin back
hostAndPort.host = host
hostAndPort.port = port

const server = http.createServer((request, response) => {
  // SST: Escape for Notification, etc.
  if (request.method === 'OPTIONS') {
    response.writeHead(202, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' })
    response.end('go ahead')
    return
  } else if (request.url === '/get-info') {
    response.writeHead(201, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' })
    response.end(JSON.stringify({
      os: {
        cpus: os.cpus(),
        freemem: os.freemem(),
        totalmem: os.totalmem(),
        loadavg: os.loadavg(),
        uptime: os.uptime()
      },
      providerFallbacks,
      customMessage
    }))
    return
  } else if (request.url === '/subscribe' || request.url === '/unsubscribe' || request.url === '/get-notifications') {
    let body = ''
    let tooLarge = false
    request.on('data', chunk => {
      if (tooLarge) return
      body += chunk
      // subscription and room lists are small; stop reading anything bigger
      if (body.length > 65536) {
        tooLarge = true
        response.writeHead(413, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Connection': 'close' })
        response.end('payload too large', () => request.destroy())
      }
    })
    request.on('end', () => {
      if (tooLarge) return
      if (!body) {
        response.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Connection': 'close' })
        response.end('requires body aka payload', () => request.destroy())
        return
      }
      try {
        body = JSON.parse(body.replace(/'/g, '"')) || null
      } catch (e) {
        body = null
      }
      if (request.url === '/get-notifications') {
        if (!Array.isArray(body)) {
          response.writeHead(201, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' })
          response.end(JSON.stringify([]))
          return
        }
        response.writeHead(201, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' })
        const result = {}
        body.forEach(roomName => (result[roomName] = notifications[roomName] || []))
        response.end(JSON.stringify(result))
        return
      } else {
        // a subscription must look like a real one: https endpoint (the server POSTs to it on every message) and the two keys
        const isSubscription = typeof body?.endpoint === 'string' && body.endpoint.length < 2048 && /^https:\/\/[^/\s]+\//.test(body.endpoint) && typeof body.keys?.p256dh === 'string' && typeof body.keys?.auth === 'string'
        if (!body || typeof body.room !== 'string' || !body.room || (request.url === '/subscribe' && !isSubscription)) {
          response.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Connection': 'close' })
          response.end('body payload requires the property room, userVisibleOnly and applicationServerKey as string!', () => request.destroy())
          return
        }
        const room = body.room
        delete body.room
        const subscription = subscriptions.get(room)
        const getIndex = () => Array.isArray(subscription)
          ? subscription.findIndex(sub => JSON.stringify(sub.keys) === JSON.stringify(body.keys))
          : -1
        if (request.url === '/subscribe') {
          // keep only what the push needs; origin (the DCN web app that subscribed) is the notification's navigate target
          body = {
            endpoint: body.endpoint,
            expirationTime: body.expirationTime ?? null,
            keys: { p256dh: body.keys.p256dh, auth: body.keys.auth },
            uid: typeof body.uid === 'string' ? body.uid : undefined,
            origin: /^https?:\/\/[^/\s]+$/.test(request.headers.origin || '') ? request.headers.origin : undefined
          }
          // subscribe; the same keys again replace the entry (new uid / origin)
          if (subscription) {
            const index = getIndex()
            if (index === -1) {
              subscription.push(body)
            } else {
              subscription[index] = body
            }
          } else {
            subscriptions.set(room, [body])
          }
        } else if (subscription) {
          // unsubscribe
          const index = getIndex()
          if (index !== -1) subscription.splice(index, 1)
        }
      }
      response.writeHead(201, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' })
      response.end(request.url + 'done')
    })
    return
  }
  response.writeHead(200, { 'Content-Type': 'text/plain' })
  response.end('okay')
})

wss.on('connection', setupWSConnection)
// SST: changed
wss.on('error', err => console.error('wss error', err))

server.on('upgrade', (request, socket, head) => {
  // You may check auth of request here..
  // See https://github.com/websockets/ws#client-authentication
  /**
   * @param {any} ws
   */
  const handleAuth = ws => {
    wss.emit('connection', ws, request)
  }
  wss.handleUpgrade(request, socket, head, handleAuth)
})

// SST: changed from "port, host, ()" to only "port, ()" to not pass host at all, works on heroku
server.listen(port, () => {
  console.log(`running at '${host}' on port ${port}`)
})
