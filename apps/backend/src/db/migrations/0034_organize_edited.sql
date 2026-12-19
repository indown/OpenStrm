ALTER TABLE `organize_runs` ADD `edited_at` integer;--> statement-breakpoint
-- 升级前就在等确认的清单，查不出有没有人改过：按改过的算，作废之前照样先问一声
UPDATE `organize_runs` SET `edited_at` = `created_at` WHERE `status` = 'ready';
