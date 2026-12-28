declare module 'selfsigned' {
  interface Pems {
    private: string;
    public: string;
    cert: string;
  }
  interface GenerateOptions {
    keySize?: number;
    days?: number;
    algorithm?: string;
    extensions?: Record<string, unknown>[];
  }
  function generate(keys: unknown[], options?: GenerateOptions): Pems;
  const selfsigned: { generate: typeof generate };
  export default selfsigned;
}
