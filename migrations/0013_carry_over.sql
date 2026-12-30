-- Carry-over of unused leave (docs/PLAN.md 5.7), a rule each leave type may have.
--
-- Off: carry_max 0 means nothing moves into the next year, which is how the app
-- has always behaved. An admin turns it on under /admin/types.
--
--   carry_max    the most unused days one person takes into the next year
--   carry_until  the last month (1-12) in which leave may start on them
--   carry_from   the first year that receives any, so that turning the rule on
--                does not hand out days for years already closed
--
-- What was carried is worked out from the bookings, never stored, so there is
-- nothing to fill in and correcting an old booking corrects it as well.
ALTER TABLE leave_types ADD COLUMN carry_max REAL NOT NULL DEFAULT 0;
ALTER TABLE leave_types ADD COLUMN carry_until INTEGER NOT NULL DEFAULT 3;
ALTER TABLE leave_types ADD COLUMN carry_from INTEGER NOT NULL DEFAULT 2027;
