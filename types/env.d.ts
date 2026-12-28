// Ambient platform declarations for WebAssembly Memory64, WebGPU, OPFS sync handles,
// Cloudflare Workers, and vendored .mjs modules.

declare namespace WebAssembly {
  interface MemoryDescriptor {
    initial: number | bigint;
    maximum?: number | bigint;
    shared?: boolean;
    address?: 'i32' | 'i64';
  }
  interface Memory {
    grow(delta: number | bigint): number;
  }
  interface TableDescriptor {
    element: TableKind;
    initial: number | bigint;
    maximum?: number | bigint;
    address?: 'i32' | 'i64';
  }
  interface Table {
    readonly length: number;
    get(index: number | bigint): any;
    grow(delta: number | bigint, value?: any): number;
    set(index: number | bigint, value?: any): void;
  }
  interface GlobalDescriptor {
    value: ValueType;
    mutable?: boolean;
  }
  interface Instance {
    readonly exports: Record<string, any>;
  }
}

interface Performance {
  memory?: {
    usedJSHeapSize: number;
    totalJSHeapSize: number;
    jsHeapSizeLimit: number;
  };
}

interface Navigator {
  gpu?: any;
  deviceMemory?: number;
}

interface WorkerNavigator {
  gpu?: any;
  deviceMemory?: number;
}

interface FileSystemSyncAccessHandle {
  getSize(): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  truncate(newSize: number): void;
  flush(): void;
  close(): void;
}

interface FileSystemFileHandle {
  createSyncAccessHandle?(): Promise<FileSystemSyncAccessHandle>;
  move?(parent: FileSystemDirectoryHandle, newName?: string): Promise<void>;
}

interface FileSystemDirectoryHandle {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
}

declare var GPUBufferUsage: Record<string, number>;
declare var GPUTextureUsage: Record<string, number>;
declare var GPUShaderStage: Record<string, number>;
declare var GPUMapMode: Record<string, number>;
declare var GPUColorWrite: Record<string, number>;
declare var FixedLengthStream: {
  new (expectedLength: number): TransformStream;
};
declare var WebSocketPair: {
  new (): [any, any];
};

interface ResponseInit {
  webSocket?: any;
}

interface Window {
  xnu?: any;
  compatResult?: any;
}

declare module 'cloudflare:sockets' {
  export function connect(address: string | { hostname: string; port: number }, options?: any): any;
}

declare module '/vendor/net.mjs' {
  export const NetStack: any;
}
declare module '/vendor/net-wisp.mjs' {
  export const wispBackend: any;
}
declare module '../lib/fflate.mjs' {
  export function inflateSync(data: Uint8Array, out?: Uint8Array): Uint8Array;
  export function deflateSync(data: Uint8Array, opts?: any): Uint8Array;
}
declare module './lib/fflate.mjs' {
  export function inflateSync(data: Uint8Array, out?: Uint8Array): Uint8Array;
  export function deflateSync(data: Uint8Array, opts?: any): Uint8Array;
}
