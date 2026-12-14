CREATE TABLE `meta_sync_state` (
	`task_id` text NOT NULL,
	`rel_path` text NOT NULL,
	`local_size` integer NOT NULL,
	`local_mtime` integer NOT NULL,
	`local_sha1` text DEFAULT '' NOT NULL,
	`remote_id` text NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	PRIMARY KEY(`task_id`, `rel_path`)
);
