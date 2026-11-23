#pragma once

#include "HybridEcHighlightsSpec.hpp"

namespace margelo::nitro::echighlights {

class HybridEcHighlights : public HybridEcHighlightsSpec {
public:
  HybridEcHighlights() : HybridObject(TAG) {}

  std::optional<std::shared_ptr<ArrayBuffer>> tokenize(SourceText source,
                                                       double language) override;
};

} // namespace margelo::nitro::echighlights
