/** 产品名称相关的全部常量。正式名称确定后只需改这里（以及 package.json 的 name 和 bin）。 */
export const PRODUCT = {
  name: 'crewdev',
  /** 仓库内的配置目录。 */
  configDirName: '.crewdev',
  /** 用户主目录下的数据目录。 */
  homeDirName: '.crewdev',
  /** 覆盖数据目录位置的环境变量。 */
  homeEnvVar: 'CREWDEV_HOME',
  /** 任务分支和备份引用的前缀。 */
  branchPrefix: 'crewdev',
} as const;
