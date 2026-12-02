import { useEffect } from "react";
import { reconcileProductBatchFefoFromCurrentSnapshot } from "./productLabelBatchStore";
import { pdvBackgroundQueue } from "./pdvBackgroundQueue";

export function ProductBatchFefoSync() {
  useEffect(() => {
    let disposed = false;
    const reconcile = async () => {
      if (!disposed) await reconcileProductBatchFefoFromCurrentSnapshot();
    };
    const onCommit = () => pdvBackgroundQueue.enqueue(reconcile);
    const onFocus = () => { if (!document.hidden) onCommit(); };
    onCommit();
    window.addEventListener("nexus-pdv:canonical-commit", onCommit);
    window.addEventListener("nexus-pdv:canonical-external-write", onCommit);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      disposed = true;
      pdvBackgroundQueue.cancel(reconcile);
      window.removeEventListener("nexus-pdv:canonical-commit", onCommit);
      window.removeEventListener("nexus-pdv:canonical-external-write", onCommit);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, []);
  return null;
}
