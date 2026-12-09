// The signed-in person's open drawer session (opens one on a new drawer if
// they have none): layaway deposits and installments go through a till, and a
// layaway made with no drawer waits in POS Hold Recall instead.
//
// A session this opens stays open for other specs unless it's closed again —
// and POST /drawers/sessions hands back the open one, so a later spec would
// count this one's money — and an active drawer at a branch makes the POS
// there ask to open one. Specs using it call closeOpenedDrawers in afterEach,
// which closes the session and retires the drawer it made.
const opened = [];

export async function myDrawerSession(page, branchId) {
  const { session, created } = await page.evaluate(async (branchId) => {
    const me = App.currentUser.id;
    const open = await App.api('GET', `/drawers/sessions?employee_id=${me}&status=open`).catch(() => []);
    if (open.length) return { session: open[0], created: false };
    const drawer = await App.api('POST', '/drawers', { name: `Test till ${Date.now()}${Math.random().toString(36).slice(2, 6)}`, branch_id: branchId });
    return { session: await App.api('POST', '/drawers/sessions', { drawer_id: drawer.id, branch_id: branchId, employee_id: me, opening_float: 0 }), created: true };
  }, branchId);
  if (created) opened.push({ id: session.id, drawerId: session.drawer_id });
  return session;
}

export async function closeOpenedDrawers(page) {
  while (opened.length) {
    const { id, drawerId } = opened.pop();
    await page.evaluate(async ([id, drawerId]) => {
      await App.api('PATCH', `/drawers/sessions/${id}/close`, {}).catch(() => null);
      await App.api('DELETE', `/drawers/${drawerId}`).catch(() => null);
    }, [id, drawerId]).catch(() => null);
  }
}
