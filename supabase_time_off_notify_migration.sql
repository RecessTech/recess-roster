-- ============================================================
-- R-Shift: email managers when staff set themselves unavailable
-- Run this in the R-Shift Supabase project SQL editor.
-- ============================================================
-- The staff-roster edge function emails the addresses in
-- organisations.time_off_notify_emails the moment a staff member saves
-- time off or limited hours from the mobile Roster page. NULL or empty
-- means no email, so other organisations stay silent until they set
-- their own.
--
-- A column of its own (rather than a key inside organisations.config)
-- on purpose: the desktop app rewrites the whole config JSON from its
-- own copy, which would silently drop a key it didn't know about.
--
-- To change who gets them:
--   UPDATE organisations SET time_off_notify_emails = ARRAY['a@x.com', 'b@y.com'] WHERE id = '<org id>';

ALTER TABLE organisations ADD COLUMN IF NOT EXISTS time_off_notify_emails TEXT[];

UPDATE organisations
SET time_off_notify_emails = ARRAY['hello@itsrecess.com.au', 'clark@itsrecess.com.au']
WHERE id = '788c4cea-50dd-4284-a218-3a971c8b510d';
