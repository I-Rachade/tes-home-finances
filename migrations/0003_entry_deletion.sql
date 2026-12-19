-- The administrator can delete an entry entered by mistake. It is not erased: deleted_at hides it from the lists,
-- the cash boxes and the quotes, and deleted_by keeps who deleted it.
ALTER TABLE entries ADD COLUMN deleted_by INTEGER REFERENCES users(id);
