import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation } from "@/lib/router";
import { bindAccount } from "@/lib/account-scope";
import { buttonVariants } from "@/components/ui/button";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";

type Confirmation = { title: string; action: string; description?: string; destructive?: boolean };
type ConfirmAction = (confirmation: Confirmation) => Promise<boolean>;
const ConfirmActionContext = createContext<ConfirmAction>(async () => false);

export function ConfirmActionProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const { pathname } = useLocation();
  const [prompt, setPrompt] = useState<Confirmation | null>(null);
  const pending = useRef<{ resolve: (value: boolean) => void; scope: ReturnType<typeof bindAccount> } | null>(null);
  const trigger = useRef<HTMLElement | null>(null);

  const finish = useCallback((confirmed: boolean) => {
    const request = pending.current;
    pending.current = null;
    setPrompt(null);
    request?.resolve(confirmed && request.scope.isCurrentScope());
  }, []);

  const confirm = useCallback<ConfirmAction>((next) => {
    if (pending.current) return Promise.resolve(false);
    return new Promise((resolve) => {
      trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      pending.current = { resolve, scope: bindAccount(client) };
      setPrompt(next);
    });
  }, [client]);

  useEffect(() => {
    function cancel() {
      pending.current?.resolve(false);
      pending.current = null;
    }
    setPrompt(null);
    bindAccount(client);
    const unsubscribe = client.getQueryCache().subscribe(() => {
      if (pending.current && !pending.current.scope.isCurrentScope()) finish(false);
    });
    return () => { unsubscribe(); cancel(); };
  }, [client, finish, pathname]);

  return (
    <ConfirmActionContext.Provider value={confirm}>
      {children}
      <AlertDialog open={prompt !== null} onOpenChange={(open) => { if (!open) finish(false); }}>
        <AlertDialogContent onCloseAutoFocus={(event) => {
          if (!trigger.current?.isConnected) return;
          event.preventDefault();
          trigger.current.focus();
        }}>
          <AlertDialogHeader>
            <AlertDialogTitle>{prompt?.title}</AlertDialogTitle>
            <AlertDialogDescription className="max-h-48 overflow-y-auto whitespace-pre-wrap wrap-anywhere">
              {prompt?.description ?? "You can cancel to leave things as they are."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction className={prompt?.destructive ? buttonVariants({ variant: "destructive" }) : undefined} onClick={() => finish(true)}>
              {prompt?.action}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </ConfirmActionContext.Provider>
  );
}

export function useConfirmAction() {
  return useContext(ConfirmActionContext);
}
