ALTER TABLE "user_workspace_preferences" ADD COLUMN "time_zone_set_by_user" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "user_workspace_preferences" ADD COLUMN "preferred_name" text;--> statement-breakpoint
ALTER TABLE "user_workspace_preferences" ADD COLUMN "city" text;--> statement-breakpoint
ALTER TABLE "user_workspace_preferences" ADD COLUMN "country" text;--> statement-breakpoint
ALTER TABLE "user_workspace_preferences" ADD COLUMN "notes" text;--> statement-breakpoint
ALTER TABLE "user_workspace_preferences" ADD COLUMN "enter_while_working" text DEFAULT 'steer' NOT NULL;