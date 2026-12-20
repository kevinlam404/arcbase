import { toNamespacedPath } from "node:path";
import koffi from "koffi";

import { ToolRequestError } from "../execution.js";

function windowsTransactions() {
  const kernel = koffi.load("kernel32.dll");
  const manager = koffi.load("KtmW32.dll");
  const begin = manager.func("void * __stdcall CreateTransaction(void *, void *, uint32_t, uint32_t, uint32_t, uint32_t, void *)");
  const move = kernel.func("int __stdcall MoveFileTransactedW(str16, str16, void *, void *, uint32_t, void *)");
  const commit = manager.func("int __stdcall CommitTransaction(void *)");
  const rollback = manager.func("int __stdcall RollbackTransaction(void *)");
  const close = kernel.func("int __stdcall CloseHandle(void *)");
  const invalidHandle = (1n << BigInt(koffi.sizeof("void *") * 8)) - 1n;

  return (path: string, staged: string, saved: string, validate: () => void) => {
    const transaction = begin(null, null, 0, 0, 0, 5000, null);
    if (!transaction || transaction === invalidHandle) throw new ToolRequestError("ATOMIC_REPLACE_UNAVAILABLE");
    let committed = false;
    try {
      const destination = toNamespacedPath(path);
      if (!move(destination, toNamespacedPath(saved), null, null, 0, transaction) ||
          !move(toNamespacedPath(staged), destination, null, null, 0, transaction)) {
        validate();
        throw new ToolRequestError("ATOMIC_REPLACE_UNAVAILABLE");
      }
      validate();
      if (!commit(transaction)) throw new ToolRequestError("RECOVERY_REQUIRED");
      committed = true;
    } finally {
      if (!committed) rollback(transaction);
      close(transaction);
    }
  };
}

let transaction: ReturnType<typeof windowsTransactions> | undefined;

export function replaceTransacted(path: string, staged: string, saved: string, validate: () => void) {
  transaction ??= windowsTransactions();
  transaction(path, staged, saved, validate);
}

function nativeExchange() {
  const libc = koffi.load(null);
  if (process.platform === "linux") {
    const rename = libc.func("int renameat2(int, str, int, str, unsigned int)");
    const currentDirectory = -100;
    const exchange = 2;
    return (a: string, b: string) => rename(currentDirectory, a, currentDirectory, b, exchange);
  }
  if (process.platform === "darwin") {
    const rename = libc.func("int renamex_np(str, str, unsigned int)");
    const swap = 2;
    return (a: string, b: string) => rename(a, b, swap);
  }
  throw new ToolRequestError("ATOMIC_REPLACE_UNAVAILABLE");
}

let exchange: ReturnType<typeof nativeExchange> | undefined;

export function exchangeFiles(path: string, staged: string) {
  exchange ??= nativeExchange();
  if (exchange(path, staged) !== 0) throw new ToolRequestError("ATOMIC_REPLACE_UNAVAILABLE");
}
