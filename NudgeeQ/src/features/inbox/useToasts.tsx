import { useCallback, useState } from "react";
import Toasts, { type Toast } from "./Toasts";

export function useToasts() {
  const [items, setItems] = useState<Toast[]>([]);
  const addToast = useCallback((t: Omit<Toast, "id">) => {
    const id = Math.random().toString(36).slice(2);
    setItems((list) => [...list, { id, ...t }]);
    setTimeout(() => setItems((list) => list.filter((x) => x.id !== id)), 3500);
  }, []);
  const renderer = () => <Toasts items={items} />;
  return { addToast, renderer };
}
