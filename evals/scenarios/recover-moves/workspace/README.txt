For each row, compare the contents against the plan, treating the final newline as part of the text.
If both files are absent, mark missing. A mismatched file means conflict, even when it is the only file.
If only a matching destination exists, mark done. Both matching means duplicate. In these cases leave files untouched.
Only a matching source with no target may be moved (status moved).
