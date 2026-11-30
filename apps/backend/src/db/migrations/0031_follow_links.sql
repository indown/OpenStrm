ALTER TABLE `share_follows` ADD `sharer_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `share_follows` ADD `keyword` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `share_follows` ADD `find` text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE `share_follows` ADD `links` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `share_follows` ADD `examined` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `share_follows` ADD `pending` text DEFAULT '[]' NOT NULL;