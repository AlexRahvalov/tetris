export function registerAdminRoutes(app, { store, matchmaker, requireAdmin }) {
  app.get('/api/admin/overview', (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const dbOverview = store.getAdminOverviewData();
    res.json({
      ...dbOverview,
      live: matchmaker.getLiveSnapshot(),
      bot: store.bot.getDetailedEvolution()
    });
  });

  app.patch('/api/admin/users/:id', (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    try {
      const targetId = Math.floor(Number(req.params.id) || 0);
      const updated = store.adminUpdateUser(targetId, req.body || {}, admin.id);
      if (req.body?.isBanned === true) {
        matchmaker.kickUser(targetId, 'Ваш аккаунт заблокирован администратором');
      }
      res.json({ user: updated });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Ошибка обновления игрока' });
    }
  });

  app.post('/api/admin/users/:id/reset-competitive', (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    try {
      const targetId = Math.floor(Number(req.params.id) || 0);
      const result = store.adminResetUserCompetitive(targetId);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message || 'Ошибка сброса рейтинга игрока' });
    }
  });

  app.post('/api/admin/users/:id/reset-record', (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    try {
      const targetId = Math.floor(Number(req.params.id) || 0);
      const user = store.adminResetUserRecord(targetId);
      res.json({ user });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Ошибка обнуления рекорда' });
    }
  });

  app.delete('/api/admin/users/:id', (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    try {
      const targetId = Math.floor(Number(req.params.id) || 0);
      matchmaker.kickUser(targetId, 'Аккаунт удалён администратором');
      const result = store.adminDeleteUser(targetId, admin.id);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message || 'Ошибка удаления игрока' });
    }
  });

  app.post('/api/admin/reset-all-competitive', (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    try {
      const result = store.adminResetAllCompetitive();
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message || 'Ошибка глобального сброса сезона' });
    }
  });

  app.post('/api/admin/bot/reset', (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    try {
      const result = store.bot.resetLearning(req.body?.bucket || null);
      res.json({
        ...result,
        bot: store.bot.getDetailedEvolution()
      });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Ошибка сброса обучения бота' });
    }
  });
}
