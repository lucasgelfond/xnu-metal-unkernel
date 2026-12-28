// A throwaway Worker for web/compat.ts probeWorker(), so nothing it allocates
// stays in the kernel's Worker. ?memory=1 (the page's ?probe=memory) adds the
// memory-growth probe, which reserves up to 8 GiB of address space. ?gpu=1: probeGpu() only.
import { probeWorker, probeGpu } from './compat.ts';
const q = new URLSearchParams(self.location.search);
(q.get('gpu') === '1' ? probeGpu() : probeWorker({ memory: q.get('memory') === '1' })).then((r) => self.postMessage(r), (e) => self.postMessage({ error: String(e) }));
