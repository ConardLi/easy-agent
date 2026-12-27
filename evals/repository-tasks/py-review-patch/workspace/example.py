from review import apply_patch

print(apply_patch(b"milk\n", b"@@ -1 +1 @@\n-milk\n+tea\n"))
