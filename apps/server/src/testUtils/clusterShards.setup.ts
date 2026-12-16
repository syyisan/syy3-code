// The cluster takes 300 shard locks and deletes each row on shutdown, one synced write apiece, so
// every engine a test stops costs about a second, far more on a disk with slow syncs. A test has
// one runner, which needs one shard.
process.env.SHARDS_PER_GROUP ??= "1";
