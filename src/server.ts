import { createServer, type Server } from 'node:http'
import type { Socket } from 'node:net'
import type { BridgeApp } from './app.ts'
import type { BridgeConfig, Logger } from './types.ts'

export interface ListenResult {
  host: string
  port: number
  url: string
}

export class BridgeServer {
  private readonly app: BridgeApp
  private readonly config: BridgeConfig
  private readonly logger: Logger
  private readonly server: Server
  private readonly sockets = new Set<Socket>()
  private listening = false

  constructor(options: { app: BridgeApp; config: BridgeConfig; logger: Logger }) {
    this.app = options.app
    this.config = options.config
    this.logger = options.logger
    this.server = createServer((request, response) => {
      void this.app.handle(request, response)
    })
    this.server.requestTimeout = this.config.server.requestTimeoutMs
    this.server.headersTimeout = Math.min(this.config.server.requestTimeoutMs, 60_000)
    this.server.keepAliveTimeout = 5_000
    this.server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
    })
    this.server.on('clientError', (error, socket) => {
      this.logger.warn('http client error', { error: error.message })
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    })
  }

  listen(): Promise<ListenResult> {
    return new Promise((resolvePromise, rejectPromise) => {
      const onError = (error: Error): void => {
        rejectPromise(error)
      }
      this.server.once('error', onError)
      this.server.listen(this.config.server.port, this.config.server.host, () => {
        this.server.removeListener('error', onError)
        this.listening = true
        const address = this.server.address()
        if (address === null || typeof address === 'string') {
          rejectPromise(new Error('server did not bind to a TCP address'))
          return
        }
        const host = this.config.server.host
        resolvePromise({ host, port: address.port, url: `http://${host}:${address.port}` })
      })
    })
  }

  async close(graceMs = 5_000): Promise<void> {
    if (!this.listening) return
    this.listening = false
    const closed = new Promise<void>((resolvePromise) => {
      this.server.close(() => resolvePromise())
    })
    const timeout = new Promise<void>((resolvePromise) => {
      const timer = setTimeout(resolvePromise, graceMs)
      timer.unref()
    })
    await Promise.race([closed, timeout])
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
  }
}
