DROP INDEX IF EXISTS `idx_tunnel_device_owner`;--> statement-breakpoint
DROP TABLE `client_role`;--> statement-breakpoint
DROP TABLE `client_user`;--> statement-breakpoint
ALTER TABLE `tunnel_device` DROP COLUMN `owner_user_id`;