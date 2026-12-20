# Keep authoritative resume and fact history in the cloud

Store account-owned resumes, saved versions, confirmed facts, and claim dependencies in the backend, with an IndexedDB cache for responsive editing, recovery, and limited offline use. Cloud authority supports cross-device access from the first release and lets the backend check the latest fact versions before export, including when another device has made a correction. This choice adds sync conflict handling, account access controls, and deletion to the launch scope.
