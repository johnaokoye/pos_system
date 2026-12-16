---
paths:
  - "lib/cloudinary.js"
  - "lib/protectedUploads.js"
  - "lib/signatures.js"
  - "public/js/signatures.js"
  - "public/js/photo-viewer.js"
  - "server.js"
---

# Attachment privacy, signatures and Cloudinary

- **Attachment privacy** — `server.js` refuses static access to `uploads/{quote,wo,po,rental-po,pr,payment-request,shop-use}-attachments/` (they're only served via the authenticated `/download` routes), and redirects a logged-out browser hitting one of those download links to `/?next=<link>`; `App._resumeDownloadAfterLogin()` re-opens it after sign-in. `uploads/` folders listed in `PROTECTED_UPLOAD_DIRS` (`lib/protectedUploads.js` — customer ID/reference/address-proof scans, rental and PO-approval signatures, and `approval-signatures/` — each employee's saved approval signature, stamped on approved POs/PRs/Special Projects/commission records via `resolveApprovalSignature` in `lib/signatures.js`; saved ahead of time from My Profile — `App.showMyProfile()`, opened from the top-bar name/sidebar footer — via `PUT`/`DELETE /employees/me/signature`, or for a staff member by `employees_edit` via `GET`/`PUT`/`DELETE /employees/:id/signature` on the employee form; `App._showSignatureEditor` draws or uploads, cropping and removing the paper background client-side; saving is limited to approvers — `canSignApprovals()` / `APPROVAL_SIGNATURE_KEYS` in lib/permissions.js, checked on the target employee's group for `/:id/signature`; removing is always allowed) stay static but require a session (401, or the same login redirect for a browser); emails that show those images must wrap their HTML in `inlineProtectedImages()` so they go out as CID attachments. Products and branding remain public.
- **Cloudinary** — `lib/cloudinary.js` exports `cloudUpload` / `cloudDestroy`. Configured via `cloudinary_cloud_name`, `cloudinary_api_key`, `cloudinary_api_secret` keys in the `settings` table (set through the Settings UI). Optional — without it, files stay on the server's disk.
