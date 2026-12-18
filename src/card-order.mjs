// Never mutate the shared tab cache. A topic's daily reports are separate
// tasks and do not change the date the user started tracking the topic.
export function byLaunchTime(items) {
  return items.map(item => {
    const dates = [item.startedAt, item.totalReport?.createdAt, item.createdAt, item.updatedAt];
    const time = dates.map(Date.parse).find(Number.isFinite) ?? -Infinity;
    return {item,time};
  }).sort((a,b) => b.time - a.time).map(({item}) => item);
}
