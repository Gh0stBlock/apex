// Reconcile an acknowledged model change without overwriting a newer Mac catalog update.
struct ModelChange {
    static func acknowledge(_ current: Summary, before: Summary, model: String?, effort: String?) -> Summary {
        guard current.id == before.id, current.accountId == before.accountId,
              current.provider == before.provider, current.model == before.model,
              current.effort == before.effort, current.permissionMode == before.permissionMode else { return current }
        var result = current
        if let model { result.model = model }
        if let effort { result.effort = effort }
        return result
    }
}
