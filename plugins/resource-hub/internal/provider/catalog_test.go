package provider

import (
	"context"
	"linuxwebtool.local/resource-hub/internal/domain"
	"strings"
	"testing"
)

func TestCatalogCSV(t *testing.T) {
	p := &RestJSONProvider{cfg: domain.SourceConfig{ID: "gutendex", Mapping: map[string]string{"externalId": "$.id", "title": "$.title", "formats": "$.formats"}}, cache: map[string]restCachedItem{}}
	page, err := p.readCatalog(context.Background(), strings.NewReader("Text#,Type,Issued,Title,Language,Authors,Subjects,LoCC,Bookshelves\n42,Text,2000,\"Hello, World\",en,A,B,C,D\n"), domain.SearchQuery{Keyword: "world"}, "")
	if err != nil || len(page.Items) != 1 || page.Items[0].Title != "Hello, World" || len(page.Items[0].Formats) != 1 {
		t.Fatalf("%+v %v", page, err)
	}
}
