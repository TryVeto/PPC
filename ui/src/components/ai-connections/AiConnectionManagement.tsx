import { Button } from "@/components/ui/button";

export function AiConnectionLegacyNotice({
  onAdopt,
  readOnly = false,
}: {
  onAdopt: () => void;
  readOnly?: boolean;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border p-4">
      <h3 className="text-sm font-semibold">
        This agent uses its existing sign-in
      </h3>
      <p className="text-sm text-muted-foreground">
        To change how this agent signs in, choose an AI connection in Paperclip.
        Check which account it uses and who can use it before saving.
      </p>
      {!readOnly && (
        <Button variant="outline" className="self-start" onClick={onAdopt}>
          Choose an AI connection
        </Button>
      )}
    </div>
  );
}
