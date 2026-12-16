# 高等代数学习对话的三组对照实验

本目录随《面向发散式学习的非线性对话组织方法研究》公开。使用[实验版 v0.7.3](https://github.com/kyoush111/chatgpt-topic-tree/tree/experiment-v0.7.3)在同一段学习对话上按原顺序逐轮运行，每种方法一次，从空树开始。网页历史共 32 页、325 条消息，得到 150 轮完整文字问答。三组共 450 条观测，来自同一份样本。

- [rounds.csv](rounds.csv) 逐轮归类与计时，可直接下载。
- [trees.json](trees.json) 三组最终树、跨话题关系和模型参数。
- [reproduce.py](reproduce.py) 使用 Python 3.9 以上版本执行 `python experiments/reproduce.py`，只需标准库，无需模型或密钥。可复算论文表格和树结构统计，不含重跑模型所需的个人对话。

## 主要结果

|方法|147 轮归类耗时（秒）|已知 LLM 输入 Token|归档轮数|完整树结点数|根结点数|
|---|---:|---:|---:|---:|---:|
|llm-only|272.723|1,022,123|145|35|5|
|llm-embedding|337.753|677,101|144|42|8|
|embedding-only|42.703|未调用|147|6|1|

纯 LLM 使用全部候选，混合组先按余弦相似度取前 8 个候选，两组均由 deepseek-flash 判断。仅向量组按 0.88 归类、0.82 建立父子关系。向量模型为 nomic-embed-text:latest。只在相应组使用对应参数。

第 83 至 85 轮受纯 LLM 组网络故障影响。三组逐轮比较均剔除这三轮，未剔除其他轮次。归类耗时按逐轮用时求和，不含最终层级整理。分段统计按原始轮号 1–50、51–100、101–150 进行。最终树仍对应原始 150 轮，未重跑。仅向量组最大话题在完整记录中直接归入 132 轮，筛选后为 129 轮。归档数量不能解释为准确率，本数据无独立人工标准答案。

## 字段

- method、round、include 分别为方法、原轮号及是否计入主比较（1 计入，0 排除）。question_chars、answer_chars 为原日志中的字符数。
- status 为归档状态（filed 已归档，review 待确认，failed 失败）。topic 为组内话题编号，空值表示未归档。不同方法的编号不能直接对齐。
- attempts 为尝试次数，candidates 为首次发出 LLM 请求的候选数。input_tokens、output_tokens 汇总该轮各次请求已知用量，缺失用量不计。未调用的字段留空。
- wall_ms 从该轮首次开始到末次结束，含重试等待。embedding_ms 为本地向量请求延迟之和，已包含在 wall_ms 中。top1 为首次有候选时最高的余弦相似度。
- trees.json 按 method 分组。nodes 中 id、title、parent、count、rank 依次为组内编号、话题名、父编号、直接归档轮数、原大纲排序。parent 为空表示根。links 中 source 和 target 为两端编号，type 为关联类型。

## 使用与引用

本目录的 rounds.csv 和 trees.json 按 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 许可共享。引用时请注明 kyoush111、项目 chatgpt-topic-tree、实验版本 v0.7.3 和本目录链接，标明所做修改。此许可仅适用于上述两个数据文件。

公开数据保留主题名称和聚合指标，已移除原始消息、逐轮摘要、自由文本理由、原始标识和绝对时间戳。未包含 API 密钥、私人对话链接或浏览器数据库。
