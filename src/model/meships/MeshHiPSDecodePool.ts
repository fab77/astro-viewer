import { MHRHPDecoder, createMHRHPWorker } from 'astrospatial-core/mhrhp'
import type { MHRHPSurface, MHRHPTileCoordinate } from 'astrospatial-core/mhrhp'

type Job = { signal?: AbortSignal, abort?: () => void, cancelled?: boolean, id: number, source: ArrayBuffer, coord: MHRHPTileCoordinate, sha256?: string,
  resolve: (s: MHRHPSurface) => void, reject: (e: Error) => void }
type Slot = { worker: Worker, job?: Job, timer?: ReturnType<typeof setTimeout> }
/** Explicit experimental backend; one bounded persistent pool per page. */
export class MeshHiPSDecodePool {
  private static pool?: MeshHiPSDecodePool
  private static rims = new WeakMap<MHRHPSurface, Map<string, number> | Error>()
  private idleTimer?: ReturnType<typeof setTimeout>
  static boundary(surface: MHRHPSurface): Map<string, number> | undefined {
    const rim = this.rims.get(surface)
    if (rim instanceof Error) throw rim
    return rim
  }
  private queue: Job[] = []
  private slots: Slot[] = []
  private next = 0
  private failed = false
  private constructor(private url: URL | undefined, private size: number) {}
  static decode(source: ArrayBuffer, coord: MHRHPTileCoordinate, sha256?: string, signal?: AbortSignal): Promise<MHRHPSurface> {
    if (signal?.aborted) return Promise.reject(new Error("MHRHP decode aborted"))
    const params = typeof window === 'undefined' ? null : new URLSearchParams(window.location.search)
    const mode = params?.get('mhrhpWorkers')
    const magic = String.fromCharCode(...new Uint8Array(source,0,Math.min(8,source.byteLength)))
    if (!mode || !['ADLBL002','ADLBL004','ADLBL005'].includes(magic)) return MHRHPDecoder.decode(source,coord,sha256)
    if (!['1','2','4'].includes(mode)) return Promise.reject(new Error('mhrhpWorkers must be 1, 2 or 4'))
    const override = params!.get('mhrhpWorkerURL')
    const url = override ? new URL(override, window.location.href) : undefined
    this.pool ??= new MeshHiPSDecodePool(url,Number(mode))
    return this.pool.submit(source,coord,sha256,signal)
  }
  private submit(source: ArrayBuffer, coord: MHRHPTileCoordinate, sha256?: string, signal?: AbortSignal): Promise<MHRHPSurface> {
    if (this.failed || this.queue.length >= 64) return Promise.reject(new Error('MHRHP worker pool unavailable or full'))
    clearTimeout(this.idleTimer)
    return new Promise((resolve,reject) => {
      const job: Job = {id:++this.next,source,coord,sha256,resolve,reject,signal}
      job.abort = () => {
        job.cancelled = true
        this.cleanup(job)
        const i = this.queue.indexOf(job)
        if (i >= 0) this.queue.splice(i,1)
        reject(new Error('MHRHP decode aborted'))
        this.pump()
      }
      signal?.addEventListener('abort',job.abort,{once:true})
      this.queue.push(job); this.pump()
    })
  }
  private pump(): void {
    if (this.failed) return
    try {
      while (this.queue.length) {
        let slot = this.slots.find(s=>!s.job)
        if (!slot) {
          if (this.slots.length >= this.size) return
          const worker: Worker = this.url ? new Worker(this.url,{type:'module'}) : createMHRHPWorker()
          const created: Slot = {worker}
          worker.onmessage = ({data}) => {
            const job = created.job
            if (!job || data.id !== job.id) { this.fail(new Error('MHRHP worker protocol mismatch')); return }
            clearTimeout(created.timer); created.job = undefined
            this.cleanup(job)
            if (!job.cancelled) {
              if (data.error) job.reject(new Error(data.error))
              else if (!data.surface || (!(data.boundary instanceof Map) && !data.boundaryError)) job.reject(new Error('MHRHP worker boundary protocol mismatch'))
              else {
                MeshHiPSDecodePool.rims.set(data.surface,data.boundaryError ? new Error(data.boundaryError) : data.boundary)
                if (new URLSearchParams(globalThis.location?.search ?? window.location.search).has('mhrhpProfile')) console.debug('MHRHP worker profile', {id:job.id,ms:data.ms,boundaryMs:data.boundaryMs,memory:data.memory})
                job.resolve(data.surface)
              }
            }
            this.pump()
          }
          worker.onerror = e=>this.fail(new Error(e.message || 'MHRHP worker error'))
          worker.onmessageerror = ()=>this.fail(new Error('MHRHP worker message error'))
          this.slots.push(created); slot = created
        }
        const job = this.queue.shift()!; slot.job = job
        slot.timer = setTimeout(()=>this.fail(new Error('MHRHP worker timeout')),120000)
        // Preserve the caller's source buffer for existing verification/cache ownership.
        const source = job.source.slice(0)
        slot.worker.postMessage({id:job.id,source,coord:job.coord,sha256:job.sha256},[source])
      }
      if (!this.queue.length && this.slots.every(s=>!s.job)) {
        clearTimeout(this.idleTimer)
        this.idleTimer = setTimeout(()=>this.fail(new Error('MHRHP worker pool idle')),30000)
      }
    } catch(e) { this.fail(e instanceof Error ? e : new Error(String(e))) }
  }
  private cleanup(job: Job): void {
    if (job.abort) job.signal?.removeEventListener("abort",job.abort)
  }
  private fail(error: Error): void {
    clearTimeout(this.idleTimer)
    if (MeshHiPSDecodePool.pool === this) MeshHiPSDecodePool.pool = undefined
    this.failed = true
    for (const slot of this.slots) { clearTimeout(slot.timer); if (slot.job) { this.cleanup(slot.job); slot.job.reject(error) }; slot.worker.terminate() }
    this.slots = []; for (const job of this.queue.splice(0)) { this.cleanup(job); job.reject(error) }
  }
}
