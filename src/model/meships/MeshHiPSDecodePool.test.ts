import { jest } from '@jest/globals'
import { MeshHiPSDecodePool } from './MeshHiPSDecodePool.js'

class FakeWorker {
  static instances: FakeWorker[] = []
  onmessage?: (event: {data: any}) => void
  messages: any[] = []
  terminated = false
  constructor(public url: URL, public options: WorkerOptions) { FakeWorker.instances.push(this) }
  postMessage(data: any) { this.messages.push(data) }
  terminate() { this.terminated = true }
  complete(surface: object) {
    this.onmessage?.({data:{id:this.messages.at(-1).id,surface,boundary:new Map()}})
  }
}

test('queued and running aborts discard obsolete jobs; idle pool releases workers and restarts', async () => {
  jest.useFakeTimers()
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis,'window')
  const oldWorker = Object.getOwnPropertyDescriptor(globalThis,'Worker')
  Object.defineProperty(globalThis,'window',{configurable:true,value:{location:new URL('http://localhost/?mhrhpWorkers=1')}})
  Object.defineProperty(globalThis,'Worker',{configurable:true,value:FakeWorker})
  const source = new TextEncoder().encode('ADLBL002').buffer as ArrayBuffer
  const coord = {order:8,ipix:0}
  try {
    const running = new AbortController(), queued = new AbortController()
    const a = MeshHiPSDecodePool.decode(source,coord,undefined,running.signal)
    const b = MeshHiPSDecodePool.decode(source,coord,undefined,queued.signal)
    const ar = expect(a).rejects.toThrow('aborted'), br = expect(b).rejects.toThrow('aborted')
    const worker = FakeWorker.instances[0]
    expect(worker.url.pathname).toMatch(/\/mhrhp\/internal\/wasm-worker\.mjs$/)
    expect(worker.options.type).toBe("module")
    queued.abort(); running.abort(); await ar; await br
    expect(worker.messages).toHaveLength(1)
    const c = MeshHiPSDecodePool.decode(source,coord)
    worker.complete({}) // cancelled running result; dispatch c only now
    expect(worker.messages).toHaveLength(2)
    const surface = {}
    const rim = new Map([["edge", 1]])
    worker.onmessage?.({data:{id:worker.messages.at(-1).id,surface,boundary:rim}})
    expect(MeshHiPSDecodePool.boundary(await c)).toEqual(rim)
    jest.advanceTimersByTime(30000)
    expect(worker.terminated).toBe(true)
    const d = MeshHiPSDecodePool.decode(source,coord)
    expect(FakeWorker.instances).toHaveLength(2)
    FakeWorker.instances[1].complete({}); await d
    jest.advanceTimersByTime(30000)
  } finally {
    jest.useRealTimers()
    if(oldWindow) Object.defineProperty(globalThis,'window',oldWindow); else Reflect.deleteProperty(globalThis,'window')
    if(oldWorker) Object.defineProperty(globalThis,'Worker',oldWorker); else Reflect.deleteProperty(globalThis,'Worker')
  }
})
