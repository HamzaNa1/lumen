ALTER TABLE `library_root_states` ADD `last_check_at_ms` integer;--> statement-breakpoint
ALTER TABLE `library_root_states` ADD `last_successful_check_at_ms` integer;--> statement-breakpoint
ALTER TABLE `scan_runs` ADD `origin` text;--> statement-breakpoint
ALTER TABLE `scan_runs` ADD `incomplete_folders` integer;--> statement-breakpoint
CREATE INDEX `jobs_kind_created_idx` ON `jobs` (`kind`,`created_at_ms`);--> statement-breakpoint
CREATE INDEX `playback_sessions_open_seen_idx` ON `playback_sessions` (`last_seen_at_ms`) WHERE "playback_sessions"."closed_at_ms" is null;--> statement-breakpoint
CREATE INDEX `scan_runs_discovery_idx` ON `scan_runs` (`created_at_ms`,`id`) WHERE "scan_runs"."mode" != 'refresh' or "scan_runs"."origin" is not null;