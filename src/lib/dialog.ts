export interface DialogField {
  key: string;
  label: string;
  defaultValue?: string;
  placeholder?: string;
  required?: boolean;
  monospace?: boolean;
}

export type DialogRequest =
  | {
      kind: "confirm";
      title: string;
      message: string;
      confirmLabel?: string;
      danger?: boolean;
    }
  | {
      kind: "prompt";
      title: string;
      message?: string;
      fields: DialogField[];
      confirmLabel?: string;
      danger?: boolean;
    };

export type DialogResult = boolean | Record<string, string> | null;

type DialogHandler = (req: DialogRequest) => Promise<DialogResult>;

let dialogHandler: DialogHandler | null = null;

export function registerDialogHandler(handler: DialogHandler | null): void {
  dialogHandler = handler;
}

export async function confirmDialog(opts: {
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
}): Promise<boolean> {
  if (!dialogHandler) return false;
  const res = await dialogHandler({ kind: "confirm", ...opts });
  return res === true;
}

export async function promptDialog(opts: {
  title: string;
  message?: string;
  fields: DialogField[];
  confirmLabel?: string;
  danger?: boolean;
}): Promise<Record<string, string> | null> {
  if (!dialogHandler) return null;
  const res = await dialogHandler({ kind: "prompt", ...opts });
  if (res && typeof res === "object") {
    return res;
  }
  return null;
}
