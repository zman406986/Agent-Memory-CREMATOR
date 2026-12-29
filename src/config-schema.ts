import Schema from '@deepseek-ai/schemastery';

export const racoonsConfigSchema = Schema.object({
  sessionDefaults: Schema.any()
    .description('The values a session starts from when it has no saved settings of its own'
      + ' (enabled, t1Percent, t2Percent, t3Percent; whole percents 10 to 99)')
    .volatile(),
  modelSettings: Schema.any()
    .description('Per-model trigger settings: differentiateModels, subagentsInheritParent,'
      + ' and models keyed provider/model, each with enabled and t1Percent or t1Tokens')
    .volatile(),
  t3KeepUserDeveloperText: Schema.boolean()
    .description('T3 option: carry the user and developer messages of the summarized span'
      + ' word for word under the T3 summary (default off)')
    .volatile(),
});
