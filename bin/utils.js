const Y = require('yjs')
const syncProtocol = require('y-protocols/dist/sync.cjs')
const awarenessProtocol = require('y-protocols/dist/awareness.cjs')

const encoding = require('lib0/dist/encoding.cjs')
const decoding = require('lib0/dist/decoding.cjs')
const map = require('lib0/dist/map.cjs')

const debounce = require('lodash.debounce')

const callbackHandler = require('./callback.js').callbackHandler
const isCallbackSet = require('./callback.js').isCallbackSet

const CALLBACK_DEBOUNCE_WAIT = parseInt(process.env.CALLBACK_DEBOUNCE_WAIT) || 2000
const CALLBACK_DEBOUNCE_MAXWAIT = parseInt(process.env.CALLBACK_DEBOUNCE_MAXWAIT) || 10000

const wsReadyStateConnecting = 0
const wsReadyStateOpen = 1
const wsReadyStateClosing = 2 // eslint-disable-line
const wsReadyStateClosed = 3 // eslint-disable-line

// SST: changed
const allowKeepAliveForever = process.env.ALLOW_KEEP_ALIVE_FOREVER || false

// SST: added web-push for notifications
const notificationsMax = 10
const notificationsTextMax = 10
const webpush = require('web-push')
// https://vapidkeys.com/
const crypto = require('crypto')
// VAPID keys only from the environment: the private key must never be in the repo. All DCN servers share one key pair,
// its public key is Environment.notificationPublicKey. Subject: "mailto:name@host" or an https URL, no spaces or <> (Apple rejects it).
// Without valid keys push is off; storing and /get-notifications keep working.
let pushEnabled = false
try {
  if (process.env.VAPIDDETAILS_ONE && !/^(mailto:[^\s<>@]+@[^\s<>@]+|https:\/\/[^\s<>]+)$/.test(process.env.VAPIDDETAILS_ONE)) {
    console.warn('web-push: VAPIDDETAILS_ONE must look like "mailto:name@host" or "https://host", Apple rejects other forms')
  } else if (process.env.VAPIDDETAILS_ONE && process.env.VAPIDDETAILS_TWO && process.env.VAPIDDETAILS_THREE) {
    webpush.setVapidDetails(process.env.VAPIDDETAILS_ONE, process.env.VAPIDDETAILS_TWO, process.env.VAPIDDETAILS_THREE)
    pushEnabled = true
  } else {
    console.info('web-push: using default keys')
    webpush.setVapidDetails(process.env.VAPIDDETAILS_ONE || 'mailto:<weedshaker@starsystems.ch>', process.env.VAPIDDETAILS_TWO || 'BDky-QCE7l597P075T4kcg9ctjpR2h2RLmP8gnKWSkWlB_iJCIwK9Pny6W2GEkaFSq--ugcorrDVO_Bf9HuAQes', process.env.VAPIDDETAILS_THREE || 'sx2skDDFGHBHjuSnpbRSRnzG4Oary6bADJhvhLm_N8I')
    pushEnabled = true
  }
} catch (error) {
  console.warn('web-push: invalid VAPIDDETAILS_*', error.message)
}
if (!pushEnabled) console.warn('web-push off: set VAPIDDETAILS_ONE (subject), VAPIDDETAILS_TWO (public key), VAPIDDETAILS_THREE (private key)')
// push service options: chat is urgent, stale after a day; topic = one undelivered push per room (also collapses the same message from several servers)
const serverStart = Date.now()
const pushOptions = room => ({ TTL: 86400, urgency: 'high', topic: crypto.createHash('sha256').update(room).digest('base64url').slice(0, 32) })
// Declarative Web Push (Safari 18.4): the system shows `notification` even when the service worker doesn't (no silent-push revocation);
// "mutable" still wakes the service worker to replace it. Other browsers hand the same JSON to the service worker's push event.
// Push payloads are capped at about 4 KB (after encryption), so only the fields the service worker needs go in, never the whole message.
const pushPayload = (notification, subscription) => {
  const nickname = typeof notification.nickname === 'string' ? notification.nickname.slice(0, 64) : ''
  const text = typeof notification.text === 'string' ? notification.text : ''
  const data = { room: notification.room, type: notification.type, hostAndPort: notification.hostAndPort, uid: notification.uid, nickname, text, timestamp: notification.timestamp, sendNotifications: notification.sendNotifications }
  const payload = {
    web_push: 8030,
    notification: {
      title: `Update @${notification.room}${nickname ? ` by ${nickname}` : ''}!`,
      body: text || `There has been an update in the room: ${notification.room}`,
      navigate: `${subscription.origin || 'https://decentral.ninja'}/?page=/chat&websocket-url=${encodeURIComponent(`${notification.hostAndPort}?keep-alive=86400000`)}&room=${encodeURIComponent(notification.room)}`,
      tag: [notification.room, notification.uid, notification.timestamp].join('|'),
      data
    },
    mutable: true
  }
  const json = JSON.stringify(payload)
  if (Buffer.byteLength(json) < 3000) return json
  // a very long room name: drop the optional parts
  payload.notification.title = 'Update!'
  payload.notification.body = 'There has been an update in a room.'
  delete data.nickname
  delete data.text
  return JSON.stringify(payload)
}
const subscriptions = exports.subscriptions = new Map()
const notifications = exports.notifications = {}
const hostAndPort = exports.hostAndPort = {
  host: '',
  port: '',
  protocol: 'ws://'
}

// disable gc when using snapshots!
const gcEnabled = process.env.GC !== 'false' && process.env.GC !== '0'
const persistenceDir = process.env.YPERSISTENCE || '/tmp/_leveldb' // SST: fallback value
/**
 * @type {{bindState: function(string,WSSharedDoc):void, writeState:function(string,WSSharedDoc):Promise<any>, provider: any}|null}
 */
let persistence = null
if (typeof persistenceDir === 'string') {
  console.info('Persisting documents to "' + persistenceDir + '"')
  // @ts-ignore
  const LeveldbPersistence = require('y-leveldb').LeveldbPersistence
  const ldb = new LeveldbPersistence(persistenceDir)
  persistence = {
    provider: ldb,
    bindState: async (docName, ydoc) => {
      const persistedYdoc = await ldb.getYDoc(docName)
      const newUpdates = Y.encodeStateAsUpdate(ydoc)
      ldb.storeUpdate(docName, newUpdates)
      Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(persistedYdoc))
      ydoc.on('update', update => {
        ldb.storeUpdate(docName, update)
      })
    },
    clearDocument: async (docName) => ldb.clearDocument(docName), // SST: extended exposed props according https://github.com/yjs/y-leveldb/tree/master
    writeState: async (docName, ydoc) => {}
  }
}

/**
 * @param {{bindState: function(string,WSSharedDoc):void,
 * writeState:function(string,WSSharedDoc):Promise<any>,provider:any}|null} persistence_
 */
exports.setPersistence = persistence_ => {
  persistence = persistence_
}

/**
 * @return {null|{bindState: function(string,WSSharedDoc):void,
  * writeState:function(string,WSSharedDoc):Promise<any>}|null} used persistence layer
  */
exports.getPersistence = () => persistence

/**
 * @type {Map<string,WSSharedDoc>}
 */
const docs = new Map()
// exporting docs so that others can use it
exports.docs = docs

const messageSync = 0
const messageAwareness = 1
// const messageAuth = 2

/**
 * @param {Uint8Array} update
 * @param {any} origin
 * @param {WSSharedDoc} doc
 */
const updateHandler = (update, origin, doc) => {
  const encoder = encoding.createEncoder()
  encoding.writeVarUint(encoder, messageSync)
  syncProtocol.writeUpdate(encoder, update)
  const message = encoding.toUint8Array(encoder)
  doc.conns.forEach((_, conn) => send(doc, conn, message))
}

class WSSharedDoc extends Y.Doc {
  /**
   * @param {string} name
   */
  constructor (name) {
    super({ gc: gcEnabled })
    this.name = name
    /**
     * Maps from conn to set of controlled user ids. Delete all user ids from awareness when this conn is closed
     * @type {Map<Object, Set<number>>}
     */
    this.conns = new Map()
    /**
     * @type {awarenessProtocol.Awareness}
     */
    this.awareness = new awarenessProtocol.Awareness(this)
    this.awareness.setLocalState(null)
    /**
     * @param {{ added: Array<number>, updated: Array<number>, removed: Array<number> }} changes
     * @param {Object | null} conn Origin is the connection that made the change
     */
    const awarenessChangeHandler = ({ added, updated, removed }, conn) => {
      const changedClients = added.concat(updated, removed)
      if (conn !== null) {
        const connControlledIDs = /** @type {Set<number>} */ (this.conns.get(conn))
        if (connControlledIDs !== undefined) {
          added.forEach(clientID => { connControlledIDs.add(clientID) })
          removed.forEach(clientID => { connControlledIDs.delete(clientID) })
        }
      }
      // broadcast awareness update
      const encoder = encoding.createEncoder()
      encoding.writeVarUint(encoder, messageAwareness)
      encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(this.awareness, changedClients))
      const buff = encoding.toUint8Array(encoder)
      this.conns.forEach((_, c) => {
        send(this, c, buff)
      })
    }
    this.awareness.on('update', awarenessChangeHandler)
    this.on('update', updateHandler)
    if (isCallbackSet) {
      this.on('update', debounce(
        callbackHandler,
        CALLBACK_DEBOUNCE_WAIT,
        { maxWait: CALLBACK_DEBOUNCE_MAXWAIT }
      ))
    }
    // SST: Notification
    const timeoutIDs = new Map()
    // name is the websocket URL path, percent-encoded ("chat-with%20space"); the clients name the array, subscribe and fetch with the decoded room
    let room = name
    try {
      room = decodeURIComponent(name)
    } catch (error) {}
    // this.on('update', ...) does not register the specific change on the chat array but also grabs user changes and misses chat changes. https://docs.yjs.dev/api/y.doc#event-handler
    const chat =  this.getArray(`${room}-chat-test-1`)// this could be simply 'chat' but since it has been in use with the name 'chat-test-1', we can not change it without breaking all older chats. So keep it!
    chat.observe(yjsEvent => {
      // read the changes now, before Yjs merges the items; one item can hold several messages
      const added = Array.from(yjsEvent.changes.added).flatMap(item => item.content.getContent())
      const removed = Array.from(yjsEvent.changes.deleted).flatMap(item => item.content.getContent())
      if (removed.length && Array.isArray(notifications[room])) notifications[room] = notifications[room].filter(notification => !removed.some(message => message?.timestamp === notification.timestamp && (!notification.uid || notification.uid === message?.uid)))
      // only fresh messages: after a restart a reconnecting client syncs the whole old history again
      const fresh = added.filter(message => message?.sendNotifications === true && Number.isFinite(message.timestamp) && Math.abs(Date.now() - message.timestamp) < 600000)
      if (!fresh.length) return
      // collect every message of the 1 s window (a plain debounce kept only the last one)
      const pending = timeoutIDs.get(room) || { messages: [] }
      clearTimeout(pending.id)
      pending.messages.push(...fresh)
      timeoutIDs.set(room, pending)
      pending.id = setTimeout(() => {
        timeoutIDs.delete(room)
        // a doc loaded again (the room was empty for a while) gets its recent messages synced in again: skip the known ones
        const known = new Set((notifications[room] || []).map(notification => notification.timestamp))
        const stored = pending.messages.filter(message => !known.has(message.timestamp)).sort((a, b) => a.timestamp - b.timestamp).map(message => {
          const data = structuredClone(message)
          // limit text length
          if (typeof data.text === 'string' && data.text.length > notificationsTextMax) {
            const textArr = [...data.text]
            textArr.length = notificationsTextMax
            data.text = textArr.join('') + '...'
          }
          const notification = {
            room,
            type: 'update',
            hostAndPort: `${hostAndPort.protocol}${hostAndPort.host}${hostAndPort.port ? `:${hostAndPort.port}` : ''}`,
            ...data
          }
          // every message gets stored
          if (Array.isArray(notifications[room])) {
            // only the newest notification stays complete
            if (notifications[room][0]) notifications[room][0] = { timestamp: notifications[room][0].timestamp }
            notifications[room].unshift(notification)
            if (notifications[room].length > notificationsMax) notifications[room].length = notificationsMax // don't store more than notificationsMax notifications
          } else {
            notifications[room] = [notification]
          }
          return notification
        })
        if (!pushEnabled || !subscriptions.has(room)) return
        // one push per subscriber and 1 s window: the newest message which is not the subscriber's own
        const list = []
        subscriptions.get(room).forEach(subscription => {
          // messages older than this process came in by resync after a restart; the other servers pushed them already
          const notification = stored.findLast(notification => notification.timestamp >= serverStart && (!subscription.uid || subscription.uid !== notification.uid))
          if (notification) list.push([subscription, notification])
        })
        Promise.allSettled(list.map(([subscription, notification]) => webpush.sendNotification(subscription, pushPayload(notification, subscription), pushOptions(room)))).then(results => {
          const dead = new Set()
          results.forEach((result, i) => {
            if (result.status === 'rejected') {
              const statusCode = result.reason?.statusCode
              if (statusCode === 404 || statusCode === 410) {
                dead.add(list[i][0])
              } else {
                console.warn('webpush error (not pruning)', room, statusCode, result.reason?.body || result.reason?.message)
              }
            }
          })
          if (dead.size) subscriptions.set(room, subscriptions.get(room).filter(subscription => !dead.has(subscription)))
        })
      }, 1000)
    })
  }
}

/**
 * Gets a Y.Doc by name, whether in memory or on disk
 *
 * @param {string} docname - the name of the Y.Doc to find or create
 * @param {boolean} gc - whether to allow gc on the doc (applies only when created)
 * @return {WSSharedDoc}
 */
const getYDoc = (docname, gc = true) => map.setIfUndefined(docs, docname, () => {
  const doc = new WSSharedDoc(docname)
  doc.gc = gc
  if (persistence !== null) {
    persistence.bindState(docname, doc)
  }
  docs.set(docname, doc)
  return doc
})

exports.getYDoc = getYDoc

/**
 * @param {any} conn
 * @param {WSSharedDoc} doc
 * @param {Uint8Array} message
 */
const messageListener = (conn, doc, message) => {
  try {
    const encoder = encoding.createEncoder()
    const decoder = decoding.createDecoder(message)
    const messageType = decoding.readVarUint(decoder)
    switch (messageType) {
      case messageSync:
        encoding.writeVarUint(encoder, messageSync)
        syncProtocol.readSyncMessage(decoder, encoder, doc, conn)

        // If the `encoder` only contains the type of reply message and no
        // message, there is no need to send the message. When `encoder` only
        // contains the type of reply, its length is 1.
        if (encoding.length(encoder) > 1) {
          send(doc, conn, encoding.toUint8Array(encoder))
        }
        break
      case messageAwareness: {
        awarenessProtocol.applyAwarenessUpdate(doc.awareness, decoding.readVarUint8Array(decoder), conn)
        break
      }
    }
  } catch (err) {
    console.error(err)
    doc.emit('error', [err])
  }
}

/**
 * @param {WSSharedDoc} doc
 * @param {any} conn
 */
const closeConn = (doc, conn) => {
  if (doc.conns.has(conn)) {
    /**
     * @type {Set<number>}
     */
    // @ts-ignore
    const controlledIds = doc.conns.get(conn)
    doc.conns.delete(conn)
    awarenessProtocol.removeAwarenessStates(doc.awareness, Array.from(controlledIds), null)
    // SST: extended persistence and doc live behavior
    if (doc.conns.size === 0) {
      if (keepAlive.has(doc.name) && (keepAlive.get(doc.name).delay > 0 || (allowKeepAliveForever && isNaN(keepAlive.get(doc.name).delay)))) {
        if (persistence !== null) {
          // if persisted, we store state and destroy ydocument
          persistence.writeState(doc.name, doc).then(() => {
            doc.destroy()
            keepAlive.get(doc.name).timeout = isNaN(keepAlive.get(doc.name).delay)
             ? null
             : setTimeout(() => {
                persistence.clearDocument(doc.name)
                delete notifications[doc.name]
              }, keepAlive.get(doc.name).delay)
          })
          docs.delete(doc.name)
        } else {
          keepAlive.get(doc.name).timeout = isNaN(keepAlive.get(doc.name).delay)
            ? null
            : setTimeout(() => {
              doc.destroy()
              docs.delete(doc.name)
              delete notifications[doc.name]
            }, keepAlive.get(doc.name).delay)
        }
      } else {
        if (persistence !== null) {
          doc.destroy()
          docs.delete(doc.name)
          delete notifications[doc.name]
          persistence.clearDocument(doc.name)
        } else {
          doc.destroy()
          docs.delete(doc.name)
          delete notifications[doc.name]
        }
      }
    }
    // /sst
  }
  conn.close()
}

/**
 * @param {WSSharedDoc} doc
 * @param {any} conn
 * @param {Uint8Array} m
 */
const send = (doc, conn, m) => {
  if (conn.readyState !== wsReadyStateConnecting && conn.readyState !== wsReadyStateOpen) {
    closeConn(doc, conn)
  }
  try {
    conn.send(m, /** @param {any} err */ err => { err != null && closeConn(doc, conn) })
  } catch (e) {
    closeConn(doc, conn)
  }
}

const pingTimeout = 30000

const keepAlive = new Map() // SST: keep track on query parameter "keep-alive" and delete/destroy the doc after such timeout

/**
 * @param {any} conn
 * @param {any} req
 * @param {any} opts
 */
exports.setupWSConnection = (conn, req, { docName = req.url.slice(1).split('?')[0], gc = true } = {}) => {
  conn.binaryType = 'arraybuffer'
  // SST: TODO: consider some mechanism to delete leveldb incase timeouts would get interrupted and would not execute their deletions
  // get doc, initialize if it does not exist yet
  const doc = getYDoc(docName, gc)
  // SST: know if the request is secure
  hostAndPort.protocol = req.headers.origin?.includes('https:') ? 'wss://' : 'ws://';
  [hostAndPort.host, hostAndPort.port] = req.headers.host.split(':')
  // SST: read keep-alive query parameter and delete the data after according timeouts
  if (keepAlive.has(doc.name)) clearTimeout(keepAlive.get(doc.name).timeout)
  const delay = req.url.match(/keep-alive=([^\&]*)/)
  keepAlive.set(doc.name, {
    // simulate url to read the query parameters
    delay: Number(Array.isArray(delay) && delay[1] || 86400000),
    timeout: null
  })
  // /sst
  doc.conns.set(conn, new Set())
  // listen and reply to events
  conn.on('message', /** @param {ArrayBuffer} message */ message => messageListener(conn, doc, new Uint8Array(message)))

  // Check if connection is still alive
  let pongReceived = true
  const pingInterval = setInterval(() => {
    if (!pongReceived) {
      if (doc.conns.has(conn)) {
        closeConn(doc, conn)
      }
      clearInterval(pingInterval)
    } else if (doc.conns.has(conn)) {
      pongReceived = false
      try {
        conn.ping()
      } catch (e) {
        closeConn(doc, conn)
        clearInterval(pingInterval)
      }
    }
  }, pingTimeout)
  conn.on('close', () => {
    closeConn(doc, conn)
    clearInterval(pingInterval)
  })
  conn.on('pong', () => {
    pongReceived = true
  })
  // SST: changed
  // without this, any per-connection error (e.g. oversized frame) is an
  // unhandled 'error' event and crashes the entire process, not just this conn
  conn.on('error', (err) => {
    console.error('ws connection error', doc.name, err)
    closeConn(doc, conn)
    clearInterval(pingInterval)
  })
  // put the following in a variables in a block so the interval handlers don't keep in in
  // scope
  {
    // send sync step 1
    const encoder = encoding.createEncoder()
    encoding.writeVarUint(encoder, messageSync)
    syncProtocol.writeSyncStep1(encoder, doc)
    send(doc, conn, encoding.toUint8Array(encoder))
    const awarenessStates = doc.awareness.getStates()
    if (awarenessStates.size > 0) {
      const encoder = encoding.createEncoder()
      encoding.writeVarUint(encoder, messageAwareness)
      encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(doc.awareness, Array.from(awarenessStates.keys())))
      send(doc, conn, encoding.toUint8Array(encoder))
    }
  }
}
