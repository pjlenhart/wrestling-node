-- Boys/girls and varsity/JV for duals.
--
-- Run this on the server BEFORE merging the API change: the API writes these
-- columns on every dual it records, and a merge to main deploys at once.
--
-- Every team match recorded so far was a boys' varsity dual, so the defaults
-- describe them. Stored scoresheets get NULL, which the API reads as "work it
-- out": the division from the sheet's weights, the level as varsity.

ALTER TABLE wrestlingdb.wrestling_teammatch
    ADD COLUMN division VARCHAR(5) NOT NULL DEFAULT 'Boys',
    ADD COLUMN level VARCHAR(7) NOT NULL DEFAULT 'Varsity';

ALTER TABLE wrestlingdb.wrestling_livescoresheet
    ADD COLUMN division VARCHAR(5) NULL,
    ADD COLUMN level VARCHAR(7) NULL;
