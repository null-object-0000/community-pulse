// Legacy snapshots predate the two subtopics. Reuse the catalog's localized
// products and first-seen dates, including matches filed under other use cases.
const D = require('../../web/shared.js');
const { rangeStats, offsetDate, buildCluster } = require('./build-site-snapshot.js');

function lifestyleLibraries(model, readProjects) {
  const parent = 'lifestyle-entertainment';
  const children = D.facetChildren('useCases', parent);
  // 已回填的库以当前标签为准，避免用新译文重猜分类，或把已撤下的关联重新加回来。
  const available = new Set(model.catalogClusters.filter(row => row.type === 'useCases').map(row => row.id));
  if (children.every(id => available.has(id))) return [];
  const groups = new Map([parent, ...children].map(id => [id, new Map()]));
  for (const cluster of model.catalogClusters) {
    if (cluster.type !== 'useCases') continue;
    for (const product of readProjects(cluster)) {
      const topics = D.lifestyleTopics(product);
      if (children.includes(cluster.id) && !topics.includes(cluster.id)) topics.push(cluster.id);
      if (!topics.length && cluster.id !== parent) continue;
      for (const id of [parent, ...topics]) {
        const group = groups.get(id);
        const prior = group.get(product.productId);
        if (!prior || prior.trendDate > product.trendDate) group.set(product.productId, product);
      }
    }
  }
  const { latest, baseline, recent } = model;
  const libraries = [];
  for (const [id, group] of groups) {
    const projects = [...group.values()].sort((a, b) => b.trendDate.localeCompare(a.trendDate) || a.productId.localeCompare(b.productId));
    const ranges = rangeStats(projects, latest);
    const current = projects.filter(p => p.trendDate >= recent.start);
    const count = (start, end) => projects.filter(p => p.trendDate >= start && p.trendDate <= end).length;
    const previousCount = count(baseline.from, baseline.to);
    const weekly = Array.from({ length: 12 }, (_, i) => {
      const start = offsetDate(latest, i * 7 - 83), end = offsetDate(start, 6);
      return { start, end, count: count(start, end) };
    });
    const examples = current.slice(0, 4).map(p => ({
      title: p.title, url: p.projectPath || p.url, internal: Boolean(p.projectPath), date: p.trendDate,
    }));
    const type = 'useCases';
    const cluster = buildCluster({
      id, parentId: D.facetParent(type, id), path: `/trends/use-cases/${id}/`,
      currentCount: current.length, previousCount, sourceCount: ranges.recent.sources,
      isNew: current.length > 0 && !previousCount, weekly, examples,
      growth: previousCount ? (current.length / recent.days) / (previousCount / baseline.days) - 1 : null,
    }, type, ranges, current);
    libraries.push({ cluster, payload: { schemaVersion: 2, type, id, latest, ranges, projects } });
  }
  return libraries;
}
module.exports = { lifestyleLibraries };
