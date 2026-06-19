/// <reference types="vite/client" />

interface SerialPort {
  open(options: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  writable: WritableStream<Uint8Array> | null;
}

interface Navigator {
  serial?: {
    requestPort(): Promise<SerialPort>;
  };
}
